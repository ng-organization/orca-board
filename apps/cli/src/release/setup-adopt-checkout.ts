import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  InstalledReleaseMetadataSchema,
  RELEASE_METADATA_FILENAME,
  deriveBoardBuildId,
  extractBoardScriptPaths,
  formatReleaseArchiveFilename,
  parseJson,
  resolveReleaseTarget,
} from "@orca-board/contract";
import {
  assertNotOwnerCopyInIsolatedRun,
  extractTarGzToEmptyDir,
  replaceSymlinkAtomic,
} from "@orca-board/host-runtime";
import { z } from "zod";
import { resolveManagedInstallPaths } from "../system-service/service-spec.ts";
import type { ServicePlatformAdapter } from "../system-service/service-platform.ts";

const ReleaseMetaLooseSchema = z.looseObject({
  buildId: z.string().min(1).optional(),
  commitSha: z.string().optional(),
  nodeVersion: z.string().optional(),
  builtAt: z.string().optional(),
});
const CHECKOUT_PACK_VERSION = "0.0.0";
const FALLBACK_NODE_VERSION = "26.13.1";

export type CheckoutValidationErrorCode = "not_git" | "dirty" | "not_ancestor" | "sha_failed";

export type CheckoutBuilder = (params: {
  readonly checkoutPath: string;
  readonly installRoot: string;
  readonly shortSha: string;
  readonly versionId: string;
  readonly versionDir: string;
}) => Promise<{ readonly ok: true; readonly buildId?: string } | { readonly ok: false; readonly detail: string }>;

function escapeSqlLiteral(value: string): string {
  return value.replaceAll("'", "''");
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function fsyncPath(filePath: string, isDir: boolean): void {
  const fd = openSync(filePath, isDir ? "r" : "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function findMissingManagedEntriesInDir(versionDir: string): readonly string[] {
  const missing: string[] = [];
  const nodePath = join(versionDir, "bin", "node");
  const serverEntryPath = join(versionDir, "app", "apps", "server", "src", "index.ts");
  if (!existsSync(nodePath)) missing.push(nodePath);
  if (!existsSync(serverEntryPath)) missing.push(serverEntryPath);
  return missing;
}

export function findMissingManagedEntries(installRoot: string): readonly string[] {
  const managed = resolveManagedInstallPaths(installRoot);
  const missing: string[] = [];
  if (!existsSync(managed.nodePath)) missing.push(managed.nodePath);
  if (!existsSync(managed.serverEntryPath)) missing.push(managed.serverEntryPath);
  return missing;
}

export function deriveVersionDirBuildId(versionDir: string): string | null {
  const metaPath = join(versionDir, RELEASE_METADATA_FILENAME);
  if (existsSync(metaPath)) {
    try {
      const metaBuildId = parseJson(readFileSync(metaPath, "utf8"), ReleaseMetaLooseSchema).buildId;
      if (metaBuildId !== undefined && metaBuildId.trim().length > 0) return metaBuildId;
    } catch (err: unknown) {
      if (!(err instanceof SyntaxError || err instanceof z.ZodError)) throw err;
    }
  }
  const boardDistDir = join(versionDir, "app", "apps", "board", "dist");
  const indexPath = join(boardDistDir, "index.html");
  if (!existsSync(indexPath)) return null;
  const indexHtml = readFileSync(indexPath, "utf8");
  if (indexHtml.trim().length === 0) return null;
  const scriptContents: string[] = [];
  for (const relScriptPath of extractBoardScriptPaths(indexHtml)) {
    const fullScriptPath = join(boardDistDir, relScriptPath.slice(1));
    if (existsSync(fullScriptPath)) scriptContents.push(readFileSync(fullScriptPath, "utf8"));
  }
  return deriveBoardBuildId(indexHtml, scriptContents);
}

export function backupSqliteForAdopt(dbFile: string, backupsDir: string, stamp: string): string {
  assertNotOwnerCopyInIsolatedRun({ dirs: [backupsDir], files: [dbFile] });
  mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
  const finalPath = join(backupsDir, `upgrade-before-adopt-${stamp}.sqlite`);
  const tmpPath = join(backupsDir, `.upgrade-before-adopt-${stamp}-${randomBytes(4).toString("hex")}.sqlite.tmp`);
  rmSync(tmpPath, { force: true });
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    db.exec(`VACUUM INTO '${escapeSqlLiteral(tmpPath)}'`);
    fsyncPath(tmpPath, false);
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, finalPath);
    fsyncPath(backupsDir, true);
    return finalPath;
  } catch (err: unknown) {
    rmSync(tmpPath, { force: true });
    throw err;
  } finally {
    db.close();
  }
}

export function restoreSqliteFromBackup(backupPath: string, dbFile: string): void {
  assertNotOwnerCopyInIsolatedRun({ files: [dbFile, backupPath] });
  const tmpPath = `${dbFile}.restore-${randomBytes(4).toString("hex")}.tmp`;
  copyFileSync(backupPath, tmpPath);
  fsyncPath(tmpPath, false);
  chmodSync(tmpPath, 0o600);
  rmSync(`${dbFile}-wal`, { force: true });
  rmSync(`${dbFile}-shm`, { force: true });
  renameSync(tmpPath, dbFile);
  fsyncPath(dirname(dbFile), true);
}

async function switchCurrentLinkAtomic(installRoot: string, versionId: string): Promise<void> {
  assertNotOwnerCopyInIsolatedRun({ dirs: [installRoot], files: [join(installRoot, "current")] });
  await replaceSymlinkAtomic(join(installRoot, "current"), join("versions", versionId));
}

function writeLauncherWrapperAtomic(installRoot: string, binDir: string): string {
  const launcherFile = join(binDir, "orca");
  assertNotOwnerCopyInIsolatedRun({ files: [launcherFile] });
  mkdirSync(binDir, { recursive: true, mode: 0o755 });
  const content = `#!/bin/sh\nexec ${shellQuote(join(installRoot, "current", "bin", "orca"))} "$@"\n`;
  const tmpPath = join(binDir, `.orca-${randomBytes(4).toString("hex")}.tmp`);
  try {
    writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o755 });
    fsyncPath(tmpPath, false);
    chmodSync(tmpPath, 0o755);
    renameSync(tmpPath, launcherFile);
    fsyncPath(binDir, true);
    return launcherFile;
  } catch (err: unknown) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

export async function validateGitCheckout(
  checkoutPath: string,
  adapter: ServicePlatformAdapter,
): Promise<{ readonly ok: true; readonly shortSha: string } | { readonly ok: false; readonly code: CheckoutValidationErrorCode; readonly detail: string }> {
  const top = await adapter.runCommand("git", ["-C", checkoutPath, "rev-parse", "--is-inside-work-tree"], 5_000);
  if (top.exitCode !== 0 || top.stdout.trim() !== "true") return { ok: false, code: "not_git", detail: "not a git checkout" };
  const status = await adapter.runCommand("git", ["-C", checkoutPath, "status", "--porcelain"], 5_000);
  if (status.exitCode !== 0 || status.stdout.trim().length > 0) return { ok: false, code: "dirty", detail: "working tree is not clean" };
  const anc = await adapter.runCommand("git", ["-C", checkoutPath, "merge-base", "--is-ancestor", "HEAD", "origin/main"], 5_000);
  if (anc.exitCode !== 0) return { ok: false, code: "not_ancestor", detail: "HEAD is not an ancestor of origin/main" };
  const sha = await adapter.runCommand("git", ["-C", checkoutPath, "rev-parse", "--short=12", "HEAD"], 5_000);
  if (sha.exitCode !== 0 || sha.stdout.trim().length === 0) return { ok: false, code: "sha_failed", detail: "failed to read HEAD sha" };
  return { ok: true, shortSha: sha.stdout.trim() };
}

export async function extractArchiveIntoVersionDir(
  archivePath: string,
  versionDir: string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly detail: string }> {
  const versionsRoot = dirname(versionDir);
  mkdirSync(versionsRoot, { recursive: true, mode: 0o755 });
  const rand = randomBytes(4).toString("hex");
  const tmpDir = join(versionsRoot, `.${basename(versionDir)}-${rand}.tmp`);
  const trashDir = join(versionsRoot, `.${basename(versionDir)}-trash-${rand}`);
  let movedOld = false;
  try {
    const extracted = await extractTarGzToEmptyDir(archivePath, tmpDir);
    if (!extracted.ok) return { ok: false, detail: extracted.message };
    const missing = findMissingManagedEntriesInDir(tmpDir);
    if (missing.length > 0) return { ok: false, detail: `extracted archive missing required entries: ${missing.join(", ")}` };
    if (existsSync(versionDir)) {
      renameSync(versionDir, trashDir);
      movedOld = true;
    }
    renameSync(tmpDir, versionDir);
    fsyncPath(versionsRoot, true);
    if (movedOld) rmSync(trashDir, { recursive: true, force: true });
    return { ok: true };
  } catch (err: unknown) {
    if (movedOld && !existsSync(versionDir) && existsSync(trashDir)) renameSync(trashDir, versionDir);
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function defaultCheckoutBuilder(
  adapter: ServicePlatformAdapter,
  params: Parameters<CheckoutBuilder>[0],
): Promise<{ readonly ok: true; readonly buildId?: string } | { readonly ok: false; readonly detail: string }> {
  const pkgScript = join(params.checkoutPath, "tools", "release", "release-package.ts");
  if (!existsSync(pkgScript)) return { ok: false, detail: `release packager not found at ${pkgScript}` };
  const target = resolveReleaseTarget(adapter.platform, process.arch);
  if (target === null) return { ok: false, detail: `unsupported release target: ${adapter.platform}-${process.arch}` };
  const shaRes = await adapter.runCommand("git", ["-C", params.checkoutPath, "rev-parse", "HEAD"], 5_000);
  if (shaRes.exitCode !== 0 || shaRes.stdout.trim().length === 0) return { ok: false, detail: "failed to read full HEAD commit sha" };
  const stagingOut = join(params.installRoot, "staging", `${params.versionId}-pack-${randomBytes(3).toString("hex")}`);
  mkdirSync(stagingOut, { recursive: true, mode: 0o700 });
  try {
    const res = await adapter.runCommand(
      adapter.execPath,
      [pkgScript, "--tag", `v${CHECKOUT_PACK_VERSION}`, "--commit", shaRes.stdout.trim(), "--seq", "1", "--out-dir", stagingOut, "--local-node-bin", adapter.execPath],
      120_000,
    );
    if (res.exitCode !== 0) {
      const stderr = res.stderr.trim();
      const stdout = res.stdout.trim();
      return { ok: false, detail: stderr.length > 0 ? stderr : stdout.length > 0 ? stdout : `exit code ${String(res.exitCode)}` };
    }
    const archivePath = join(stagingOut, formatReleaseArchiveFilename(CHECKOUT_PACK_VERSION, target));
    if (!existsSync(archivePath)) return { ok: false, detail: `packaged archive missing at ${archivePath}` };
    const extracted = await extractArchiveIntoVersionDir(archivePath, params.versionDir);
    if (!extracted.ok) return extracted;
    const buildId = deriveVersionDirBuildId(params.versionDir);
    return { ok: true, ...(buildId !== null ? { buildId } : {}) };
  } finally {
    rmSync(stagingOut, { recursive: true, force: true });
  }
}

function normalizeCheckoutReleaseMetadata(versionDir: string, versionId: string, shortSha: string, buildId: string, platform: string): void {
  const metaPath = join(versionDir, RELEASE_METADATA_FILENAME);
  let existing: z.infer<typeof ReleaseMetaLooseSchema> = {};
  if (existsSync(metaPath)) {
    try {
      const raw = readFileSync(metaPath, "utf8");
      if (InstalledReleaseMetadataSchema.safeParse(parseJson(raw, z.unknown())).success) return;
      existing = parseJson(raw, ReleaseMetaLooseSchema);
    } catch (err: unknown) {
      if (!(err instanceof SyntaxError || err instanceof z.ZodError)) throw err;
    }
  }
  const commitCandidate = existing.commitSha ?? "";
  const commitSha = /^[0-9a-f]{40}$/u.test(commitCandidate) ? commitCandidate : shortSha.padEnd(40, "0").slice(0, 40);
  const metadata = {
    schemaVersion: 1, version: versionId, releaseSeq: null, tag: versionId, commitSha,
    target: resolveReleaseTarget(platform, process.arch) ?? "linux-x64",
    nodeVersion: existing.nodeVersion ?? FALLBACK_NODE_VERSION,
    builtAt: existing.builtAt ?? new Date().toISOString(), buildId,
  };
  writeFileSync(metaPath, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
}

export async function stageCheckoutIntoDir(params: {
  readonly checkoutPath: string; readonly shortSha: string; readonly installRoot: string;
  readonly stagingDir: string; readonly adapter: ServicePlatformAdapter; readonly checkoutBuilder?: CheckoutBuilder;
}): Promise<{ readonly ok: true; readonly versionId: string; readonly buildId: string } | { readonly ok: false; readonly detail: string }> {
  const versionId = `checkout-${params.shortSha}`;
  assertNotOwnerCopyInIsolatedRun({ dirs: [params.installRoot, params.stagingDir] });
  const builder = params.checkoutBuilder ?? ((p) => defaultCheckoutBuilder(params.adapter, p));
  const built = await builder({ checkoutPath: params.checkoutPath, installRoot: params.installRoot, shortSha: params.shortSha, versionId, versionDir: params.stagingDir });
  if (!built.ok) return built;
  const missing = findMissingManagedEntriesInDir(params.stagingDir);
  if (missing.length > 0) return { ok: false, detail: `version directory incomplete (${missing.join(", ")}): ${params.stagingDir}` };
  const buildId = built.buildId ?? deriveVersionDirBuildId(params.stagingDir) ?? `build-${versionId}`;
  normalizeCheckoutReleaseMetadata(params.stagingDir, versionId, params.shortSha, buildId, params.adapter.platform);
  return { ok: true, versionId, buildId };
}

export async function buildAndActivateFromCheckout(params: {
  readonly checkoutPath: string; readonly shortSha: string; readonly installRoot: string;
  readonly binDir: string; readonly adapter: ServicePlatformAdapter; readonly checkoutBuilder?: CheckoutBuilder;
}): Promise<{ readonly ok: true; readonly versionId: string; readonly buildId?: string; readonly launcherPath: string } | { readonly ok: false; readonly detail: string }> {
  const versionId = `checkout-${params.shortSha}`;
  const versionDir = join(params.installRoot, "versions", versionId);
  assertNotOwnerCopyInIsolatedRun({ dirs: [params.installRoot, versionDir], files: [join(params.binDir, "orca")] });
  const builder = params.checkoutBuilder ?? ((p) => defaultCheckoutBuilder(params.adapter, p));
  const built = await builder({ checkoutPath: params.checkoutPath, installRoot: params.installRoot, shortSha: params.shortSha, versionId, versionDir });
  if (!built.ok) return built;
  const missing = findMissingManagedEntriesInDir(versionDir);
  if (missing.length > 0) return { ok: false, detail: `version directory incomplete (${missing.join(", ")}): ${versionDir}` };
  await switchCurrentLinkAtomic(params.installRoot, versionId);
  const launcherPath = writeLauncherWrapperAtomic(params.installRoot, params.binDir);
  return { ok: true, versionId, ...(built.buildId !== undefined ? { buildId: built.buildId } : {}), launcherPath };
}
