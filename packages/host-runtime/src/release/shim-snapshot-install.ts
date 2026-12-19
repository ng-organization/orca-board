import { randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { chmod, copyFile, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { assertNotOwnerCopyInIsolatedRun } from "../paths/owner-copy.ts";
import { verifyShimManifestJson } from "./dependency-checks.ts";
import {
  renderGhLauncherScript,
  renderGitLauncherScript,
  type GitLauncherFastPathPolicy,
  type LauncherRenderParams,
} from "./shim-launcher-render.ts";
import {
  computeSnapshotDigest,
  unlockTreeWritable,
} from "./shim-snapshot-integrity.ts";

const SHIM_SELF_MARKERS: readonly string[] = [
  "ORCA_BOARD_SHIM_DIGEST=",
  "check-git-push.mjs",
  "check-outbound-github.mjs",
];

function isExpectedFsErr(err: unknown): boolean {
  return err instanceof Error && "code" in err && (err.code === "ENOENT" || err.code === "ENOTDIR" || err.code === "EACCES");
}

async function isExecutableNonShim(candidate: string): Promise<boolean> {
  try {
    const info = statSync(candidate);
    if (!info.isFile() || (info.mode & 0o111) === 0) return false;
    const handle = await open(candidate, "r");
    try {
      const buf = Buffer.alloc(4096);
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      const head = buf.subarray(0, bytesRead);
      if (head.includes(0)) return true;
      const text = head.toString("utf8");
      return !SHIM_SELF_MARKERS.some((marker) => text.includes(marker));
    } finally {
      await handle.close();
    }
  } catch (err: unknown) {
    if (isExpectedFsErr(err)) return false;
    throw err;
  }
}

async function resolveRealSystemBinary(
  name: "git" | "gh",
  skipDir: string,
  pathText?: string,
): Promise<string> {
  const normalizedSkip = resolve(skipDir);
  const dirs = ["/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin", ...(pathText ?? "").split(":")];
  for (const rawDir of dirs) {
    const trimmed = rawDir.trim();
    if (trimmed.length === 0 || resolve(trimmed) === normalizedSkip) continue;
    const candidate = join(trimmed, name);
    if (await isExecutableNonShim(candidate)) return candidate;
  }
  return `/usr/bin/${name}`;
}

function resolveBashBinary(pathText?: string): string {
  for (const candidate of ["/bin/bash", "/usr/bin/bash", "/opt/homebrew/bin/bash", "/usr/local/bin/bash"]) {
    if (existsSync(candidate)) return candidate;
  }
  for (const dir of (pathText ?? "").split(":")) {
    const trimmed = dir.trim();
    if (trimmed.length > 0 && existsSync(join(trimmed, "bash"))) return join(trimmed, "bash");
  }
  return "/bin/bash";
}

async function writeFileAtomicIfChanged(filePath: string, content: string, mode: number): Promise<boolean> {
  if (existsSync(filePath)) {
    const existing = await readFile(filePath, "utf8");
    const existingMode = (await stat(filePath)).mode & 0o777;
    if (existing === content && existingMode === mode) return false;
  }
  await mkdir(dirname(filePath), { recursive: true, mode: 0o755 });
  const tmpPath = `${filePath}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmpPath, content, { encoding: "utf8", mode });
  await chmod(tmpPath, mode);
  await rename(tmpPath, filePath);
  return true;
}

async function copyFileAtomicIfChanged(srcPath: string, destPath: string, mode: number): Promise<boolean> {
  const srcBytes = await readFile(srcPath);
  if (existsSync(destPath)) {
    const existing = await readFile(destPath);
    const existingMode = (await stat(destPath)).mode & 0o777;
    if (existing.equals(srcBytes) && existingMode === mode) return false;
  }
  await mkdir(dirname(destPath), { recursive: true, mode: 0o755 });
  const tmpPath = `${destPath}.${randomBytes(4).toString("hex")}.tmp`;
  await copyFile(srcPath, tmpPath);
  await chmod(tmpPath, mode);
  await rename(tmpPath, destPath);
  return true;
}

async function copySnapshotAtomic(params: {
  readonly sourceDir: string;
  readonly releaseDir: string;
  readonly shimsDir: string;
  readonly version: string;
  readonly files: readonly string[];
}): Promise<void> {
  const stagingDir = join(params.shimsDir, "releases", `.staging-${params.version}-${randomBytes(4).toString("hex")}`);
  try {
    for (const rel of params.files) {
      const dest = join(stagingDir, rel);
      await mkdir(dirname(dest), { recursive: true, mode: 0o755 });
      await copyFile(join(params.sourceDir, rel), dest);
      await chmod(dest, rel === "git-push-hooks/pre-push" ? 0o555 : 0o444);
    }
    if (existsSync(params.releaseDir)) {
      const trashDir = join(params.shimsDir, "releases", `.trash-${params.version}-${randomBytes(4).toString("hex")}`);
      await rename(params.releaseDir, trashDir);
      await unlockTreeWritable(trashDir);
      await rm(trashDir, { recursive: true, force: true });
    }
    await rename(stagingDir, params.releaseDir);
  } catch (err: unknown) {
    await unlockTreeWritable(stagingDir);
    await rm(stagingDir, { recursive: true, force: true });
    throw err;
  }
}

export interface InstallShimsFromSnapshotOptions {
  readonly snapshotSourceDir: string;
  readonly gitleaksSourcePath: string | null;
  readonly installRoot: string;
  readonly binDir: string;
  readonly shimsDir: string;
  readonly privateConfigPath: string;
  readonly fastPathPolicy: GitLauncherFastPathPolicy;
  readonly envPath?: string;
}

export interface InstallShimsFromSnapshotResult {
  readonly version: string;
  readonly digest: string;
  readonly releaseDir: string;
  readonly gitShimPath: string;
  readonly ghShimPath: string;
  readonly gitleaksPath: string;
  readonly nodeBinPath: string;
  readonly changed: boolean;
}

export async function installShimsFromSnapshot(
  options: InstallShimsFromSnapshotOptions,
): Promise<InstallShimsFromSnapshotResult> {
  const gitShimPath = join(options.binDir, "git");
  const ghShimPath = join(options.binDir, "gh");
  const gitleaksPath = join(options.shimsDir, "bin", "gitleaks");
  assertNotOwnerCopyInIsolatedRun({ dirs: [options.shimsDir], files: [gitShimPath, ghShimPath, gitleaksPath] });

  const digestRes = await computeSnapshotDigest(options.snapshotSourceDir);
  if (!digestRes.ok) throw new Error(`Shim snapshot invalid: ${digestRes.reason}`);
  const manifestRes = await verifyShimManifestJson(await readFile(join(options.snapshotSourceDir, "manifest.json"), "utf8"));
  if (!manifestRes.ok) throw new Error(`Shim snapshot manifest.json invalid: ${manifestRes.reason}`);

  const releaseDir = join(options.shimsDir, "releases", manifestRes.version);
  const nodeBinPath = join(options.installRoot, "current", "bin", "node");
  let changed = false;

  const existingDigest = existsSync(releaseDir) ? await computeSnapshotDigest(releaseDir) : null;
  if (existingDigest === null || !existingDigest.ok || existingDigest.digest !== digestRes.digest) {
    await copySnapshotAtomic({ sourceDir: options.snapshotSourceDir, releaseDir, shimsDir: options.shimsDir, version: manifestRes.version, files: digestRes.files });
    changed = true;
  }
  if (options.gitleaksSourcePath !== null && existsSync(options.gitleaksSourcePath)) {
    changed = (await copyFileAtomicIfChanged(options.gitleaksSourcePath, gitleaksPath, 0o755)) || changed;
  }

  const params: LauncherRenderParams = {
    version: manifestRes.version, digest: digestRes.digest,
    bashBin: resolveBashBinary(options.envPath), nodeBin: nodeBinPath,
    realGit: await resolveRealSystemBinary("git", options.binDir, options.envPath),
    realGh: await resolveRealSystemBinary("gh", options.binDir, options.envPath),
    gitleaksBin: gitleaksPath, privateConfig: options.privateConfigPath,
    gitShimPath, ghShimPath, releaseDir,
  };
  changed = (await writeFileAtomicIfChanged(gitShimPath, renderGitLauncherScript(params, options.fastPathPolicy), 0o755)) || changed;
  changed = (await writeFileAtomicIfChanged(ghShimPath, renderGhLauncherScript(params), 0o755)) || changed;

  return { version: manifestRes.version, digest: digestRes.digest, releaseDir, gitShimPath, ghShimPath, gitleaksPath, nodeBinPath, changed };
}
