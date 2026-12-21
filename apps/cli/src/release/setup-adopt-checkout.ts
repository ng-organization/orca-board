import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  GitCommitShaSchema,
  InstalledReleaseMetadataSchema,
  RELEASE_METADATA_FILENAME,
  parseJson,
  resolveReleaseTarget,
} from "@orca-board/contract";
import {
  assertNotOwnerCopyInIsolatedRun,
  findMissingManagedEntriesInVersionDir,
  fsyncFileOrDir,
  isMatchingCheckoutMetadataJson,
  probeBundledNodeVersion,
  replaceSymlinkAtomic,
  restoreFileBytesRemovingSqliteSidecars,
  writeLauncherWrapperAtomic,
} from "@orca-board/host-runtime";
import { z } from "zod";
import type { ServicePlatformAdapter } from "../system-service/service-platform.ts";
import { resolveManagedInstallPaths } from "../system-service/service-spec.ts";
import { deriveVersionDirBuildId } from "./artifact-verify.ts";
import { extractArchiveIntoVersionDir } from "./extract.ts";

export {
  deriveVersionDirBuildId,
  extractArchiveIntoVersionDir,
  restoreFileBytesRemovingSqliteSidecars as restoreSqliteFromBackup,
};

const ReleaseMetaLooseSchema = z.looseObject({
  buildId: z.string().min(1).optional(),
  commitSha: z.string().optional(),
  nodeVersion: z.string().optional(),
  builtAt: z.string().optional(),
});

const CHECKOUT_PACK_VERSION = "0.0.0";

export type CheckoutValidationErrorCode = "not_git" | "dirty" | "not_ancestor" | "sha_failed";

export type CheckoutBuilder = (params: {
  readonly checkoutPath: string;
  readonly installRoot: string;
  readonly shortSha: string;
  readonly commitSha?: string;
  readonly versionId: string;
  readonly versionDir: string;
}) => Promise<
  | { readonly ok: true; readonly buildId?: string }
  | { readonly ok: false; readonly detail: string }
>;

export function findMissingManagedEntries(installRoot: string): readonly string[] {
  const managed = resolveManagedInstallPaths(installRoot);
  const missing: string[] = [];
  if (!existsSync(managed.nodePath)) missing.push(managed.nodePath);
  if (!existsSync(managed.serverEntryPath)) missing.push(managed.serverEntryPath);
  return missing;
}

export function backupSqliteForAdopt(dbFile: string, backupsDir: string, stamp: string): string {
  assertNotOwnerCopyInIsolatedRun({ dirs: [backupsDir], files: [dbFile] });
  mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
  const finalPath = join(backupsDir, `upgrade-before-adopt-${stamp}.sqlite`);
  const tmpPath = join(backupsDir, `.upgrade-before-adopt-${stamp}-${randomBytes(4).toString("hex")}.sqlite.tmp`);
  rmSync(tmpPath, { force: true });
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    db.exec(`VACUUM INTO '${tmpPath.replaceAll("'", "''")}'`);
    fsyncFileOrDir(tmpPath, false);
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, finalPath);
    fsyncFileOrDir(backupsDir, true);
    return finalPath;
  } catch (err: unknown) {
    rmSync(tmpPath, { force: true });
    throw err;
  } finally {
    db.close();
  }
}

export async function validateGitCheckout(
  checkoutPath: string,
  adapter: ServicePlatformAdapter,
): Promise<
  | { readonly ok: true; readonly shortSha: string; readonly commitSha: string }
  | { readonly ok: false; readonly code: CheckoutValidationErrorCode; readonly detail: string }
> {
  const top = await adapter.runCommand("git", ["-C", checkoutPath, "rev-parse", "--is-inside-work-tree"], 5_000);
  if (top.exitCode !== 0 || top.stdout.trim() !== "true") {
    return { ok: false, code: "not_git", detail: "not a git checkout" };
  }
  const status = await adapter.runCommand("git", ["-C", checkoutPath, "status", "--porcelain"], 5_000);
  if (status.exitCode !== 0 || status.stdout.trim().length > 0) {
    return { ok: false, code: "dirty", detail: "working tree is not clean" };
  }
  const anc = await adapter.runCommand(
    "git",
    ["-C", checkoutPath, "merge-base", "--is-ancestor", "HEAD", "origin/main"],
    5_000,
  );
  if (anc.exitCode !== 0) {
    return { ok: false, code: "not_ancestor", detail: "HEAD is not an ancestor of origin/main" };
  }
  const fullShaRes = await adapter.runCommand("git", ["-C", checkoutPath, "rev-parse", "HEAD"], 5_000);
  const fullCandidate = fullShaRes.stdout.trim().toLowerCase();
  if (fullShaRes.exitCode !== 0 || !GitCommitShaSchema.safeParse(fullCandidate).success) {
    return { ok: false, code: "sha_failed", detail: "failed to read full 40-character HEAD commit sha" };
  }
  return { ok: true, commitSha: fullCandidate, shortSha: fullCandidate.slice(0, 12) };
}

export function swapStagedDirIntoPlace(tmpDir: string, versionDir: string, renameFn: typeof renameSync = renameSync): { readonly ok: true } | { readonly ok: false; readonly detail: string } {
  const missing = findMissingManagedEntriesInVersionDir(tmpDir);
  if (missing.length > 0) return { ok: false, detail: `staged checkout missing required entries: ${missing.join(", ")}` };
  const parentDir = dirname(versionDir);
  const trashDir = join(parentDir, `.${basename(versionDir)}-trash-${randomBytes(4).toString("hex")}`);
  let movedOld = false;
  try {
    if (existsSync(versionDir)) { renameFn(versionDir, trashDir); movedOld = true; }
    renameFn(tmpDir, versionDir);
    fsyncFileOrDir(parentDir, true);
    if (movedOld) rmSync(trashDir, { recursive: true, force: true });
    return { ok: true };
  } catch (err: unknown) {
    if (movedOld && !existsSync(versionDir) && existsSync(trashDir)) renameSync(trashDir, versionDir);
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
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
  const fullSha = params.commitSha ?? (await adapter.runCommand("git", ["-C", params.checkoutPath, "rev-parse", "HEAD"], 5_000)).stdout.trim();
  if (!GitCommitShaSchema.safeParse(fullSha).success) return { ok: false, detail: "failed to read full HEAD commit sha" };
  const parentDir = dirname(params.versionDir);
  mkdirSync(parentDir, { recursive: true, mode: 0o755 });
  const tmpDir = join(parentDir, `.${basename(params.versionDir)}-${randomBytes(4).toString("hex")}.tmp`);
  try {
    const pkgArgs = [pkgScript, "--tag", `v${CHECKOUT_PACK_VERSION}`, "--commit", fullSha, "--seq", "1", "--target", target, "--stage-dir", tmpDir, "--local-node-bin", adapter.execPath];
    const res = await adapter.runCommand(adapter.execPath, pkgArgs, 120_000);
    if (res.exitCode !== 0) {
      const errOut = res.stderr.trim();
      const stdOut = res.stdout.trim();
      const detail = errOut.length > 0 ? errOut : stdOut.length > 0 ? stdOut : `exit code ${String(res.exitCode)}`;
      return { ok: false, detail };
    }
    const swapped = swapStagedDirIntoPlace(tmpDir, params.versionDir);
    if (!swapped.ok) return swapped;
    const buildId = deriveVersionDirBuildId(params.versionDir);
    return { ok: true, ...(buildId !== null ? { buildId } : {}) };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function writeVerifiedCheckoutMetadata(params: {
  readonly versionDir: string;
  readonly versionId: string;
  readonly commitSha: string;
  readonly buildId: string;
  readonly adapter: ServicePlatformAdapter;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly detail: string }> {
  if (!GitCommitShaSchema.safeParse(params.commitSha).success) {
    return { ok: false, detail: `invalid 40-char commitSha: ${params.commitSha}` };
  }
  const target = resolveReleaseTarget(params.adapter.platform, process.arch);
  if (target === null) {
    return { ok: false, detail: `unsupported release target: ${params.adapter.platform}-${process.arch}` };
  }
  const metaPath = join(params.versionDir, RELEASE_METADATA_FILENAME);
  let existing: z.infer<typeof ReleaseMetaLooseSchema> = {};
  if (existsSync(metaPath)) {
    try {
      const raw = readFileSync(metaPath, "utf8");
      if (await isMatchingCheckoutMetadataJson(raw, params)) {
        return { ok: true };
      }
      existing = parseJson(raw, ReleaseMetaLooseSchema);
    } catch (err: unknown) {
      if (!(err instanceof SyntaxError || err instanceof z.ZodError)) throw err;
    }
  }
  const nodeVersion = await probeBundledNodeVersion(
    params.versionDir,
    existing.nodeVersion,
    (bin, args, timeoutMs) => params.adapter.runCommand(bin, args, timeoutMs),
  );
  const metadata = InstalledReleaseMetadataSchema.parse({
    schemaVersion: 1,
    version: params.versionId,
    releaseSeq: null,
    tag: params.versionId,
    commitSha: params.commitSha,
    target,
    nodeVersion,
    builtAt: existing.builtAt ?? new Date().toISOString(),
    buildId: params.buildId,
  });
  writeFileSync(metaPath, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
  return { ok: true };
}

export async function stageCheckoutIntoDir(params: {
  readonly checkoutPath: string;
  readonly shortSha: string;
  readonly commitSha: string;
  readonly installRoot: string;
  readonly stagingDir: string;
  readonly adapter: ServicePlatformAdapter;
  readonly checkoutBuilder?: CheckoutBuilder;
}): Promise<
  | { readonly ok: true; readonly versionId: string; readonly buildId: string }
  | { readonly ok: false; readonly detail: string }
> {
  const versionId = `checkout-${params.shortSha}`;
  assertNotOwnerCopyInIsolatedRun({ dirs: [params.installRoot, params.stagingDir] });
  const builder = params.checkoutBuilder ?? ((p) => defaultCheckoutBuilder(params.adapter, p));
  const built = await builder({
    checkoutPath: params.checkoutPath,
    installRoot: params.installRoot,
    shortSha: params.shortSha,
    commitSha: params.commitSha,
    versionId,
    versionDir: params.stagingDir,
  });
  if (!built.ok) return built;
  const missing = findMissingManagedEntriesInVersionDir(params.stagingDir);
  if (missing.length > 0) {
    return { ok: false, detail: `version directory incomplete (${missing.join(", ")}): ${params.stagingDir}` };
  }
  const buildId = built.buildId ?? deriveVersionDirBuildId(params.stagingDir);
  if (buildId === null || buildId.trim().length === 0) {
    return { ok: false, detail: "checkout build is missing buildId and board dist/index.html" };
  }
  const metaWritten = await writeVerifiedCheckoutMetadata({
    versionDir: params.stagingDir,
    versionId,
    commitSha: params.commitSha,
    buildId,
    adapter: params.adapter,
  });
  return metaWritten.ok ? { ok: true, versionId, buildId } : metaWritten;
}

export async function buildAndActivateFromCheckout(params: {
  readonly checkoutPath: string;
  readonly shortSha: string;
  readonly commitSha?: string;
  readonly installRoot: string;
  readonly binDir: string;
  readonly adapter: ServicePlatformAdapter;
  readonly checkoutBuilder?: CheckoutBuilder;
}): Promise<
  | { readonly ok: true; readonly versionId: string; readonly buildId?: string; readonly launcherPath: string }
  | { readonly ok: false; readonly detail: string }
> {
  const versionId = `checkout-${params.shortSha}`;
  const versionDir = join(params.installRoot, "versions", versionId);
  assertNotOwnerCopyInIsolatedRun({ dirs: [params.installRoot, versionDir], files: [join(params.binDir, "orca")] });
  const builder = params.checkoutBuilder ?? ((p) => defaultCheckoutBuilder(params.adapter, p));
  const built = await builder({
    checkoutPath: params.checkoutPath,
    installRoot: params.installRoot,
    shortSha: params.shortSha,
    ...(params.commitSha !== undefined ? { commitSha: params.commitSha } : {}),
    versionId,
    versionDir,
  });
  if (!built.ok) return built;
  const missing = findMissingManagedEntriesInVersionDir(versionDir);
  if (missing.length > 0) {
    return { ok: false, detail: `version directory incomplete (${missing.join(", ")}): ${versionDir}` };
  }
  const buildId = built.buildId ?? deriveVersionDirBuildId(versionDir) ?? undefined;
  if (params.commitSha !== undefined && buildId !== undefined) {
    const metaWritten = await writeVerifiedCheckoutMetadata({
      versionDir,
      versionId,
      commitSha: params.commitSha,
      buildId,
      adapter: params.adapter,
    });
    if (!metaWritten.ok) return metaWritten;
  }
  assertNotOwnerCopyInIsolatedRun({ dirs: [params.installRoot], files: [join(params.installRoot, "current")] });
  await replaceSymlinkAtomic(join(params.installRoot, "current"), join("versions", versionId));
  const launcherPath = writeLauncherWrapperAtomic(params.installRoot, params.binDir);
  return { ok: true, versionId, ...(buildId !== undefined ? { buildId } : {}), launcherPath };
}
