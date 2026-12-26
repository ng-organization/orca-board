import { randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  buildShimManifestWithNodeVersion,
  copyFileAtomicIfChanged,
  fsyncDirectoryPath,
  installRuntimeNodeAtomic,
  resolveShimRuntimeNodeVersion,
  writeFileAtomicIfChanged,
} from "../leak-guard/shim-runtime-node.ts";
import { assertNotOwnerCopyInIsolatedRun } from "../paths/owner-copy.ts";
import { verifyShimManifestJson } from "./dependency-checks.ts";
import {
  renderGhLauncherScript,
  renderGitLauncherScript,
  type GitLauncherFastPathPolicy,
  type LauncherRenderParams,
} from "./shim-launcher-render.ts";
import {
  computeLauncherSha256,
  readShimInstallRecord,
  shimInstallRecordsEqual,
  writeShimInstallRecordAtomic,
  type ShimInstallRecord,
} from "./shim-install-record.ts";
import { computeSnapshotDigest, unlockTreeWritable } from "./shim-snapshot-integrity.ts";

const SHIM_SELF_MARKERS: readonly string[] = [
  "ORCA_BOARD_SHIM_DIGEST=",
  "check-git-push.mjs",
  "check-outbound-github.mjs",
];

function isExpectedFsErr(err: unknown): boolean {
  return (
    err instanceof Error &&
    "code" in err &&
    (err.code === "ENOENT" || err.code === "ENOTDIR" || err.code === "EACCES")
  );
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
  const dirs = ["/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin", ...(pathText ?? "").split(":")]; // STOPGAP(#1705)
  for (const rawDir of dirs) {
    const trimmed = rawDir.trim();
    if (trimmed.length === 0 || resolve(trimmed) === normalizedSkip) continue;
    const candidate = join(trimmed, name);
    if (await isExecutableNonShim(candidate)) return candidate;
  }
  return `/usr/bin/${name}`;
}

function resolveBashBinary(pathText?: string): string {
  for (const candidate of ["/bin/bash", "/usr/bin/bash", "/opt/homebrew/bin/bash", "/usr/local/bin/bash"]) { // STOPGAP(#1705)
    if (existsSync(candidate)) return candidate;
  }
  for (const dir of (pathText ?? "").split(":")) {
    const trimmed = dir.trim();
    if (trimmed.length > 0 && existsSync(join(trimmed, "bash"))) return join(trimmed, "bash");
  }
  return "/bin/bash";
}

function resolveSourceNodeCandidate(options: InstallShimsFromSnapshotOptions): string {
  if (options.nodeSourcePath !== undefined && options.nodeSourcePath !== null) {
    return options.nodeSourcePath;
  }
  const siblingVersionNode = join(dirname(dirname(options.snapshotSourceDir)), "bin", "node");
  if (existsSync(siblingVersionNode)) return siblingVersionNode;
  return join(options.installRoot, "current", "bin", "node");
}

async function stageAndCommitSnapshotAtomic(params: {
  readonly sourceDir: string;
  readonly releaseDir: string;
  readonly shimsDir: string;
  readonly version: string;
  readonly files: readonly string[];
  readonly manifestText: string;
}): Promise<{ readonly digest: string; readonly changed: boolean }> {
  const rand = randomBytes(4).toString("hex");
  const stagingDir = join(params.shimsDir, "releases", `.staging-${params.version}-${rand}`);
  try {
    for (const rel of params.files) {
      const dest = join(stagingDir, rel);
      await mkdir(dirname(dest), { recursive: true, mode: 0o755 });
      if (rel === "manifest.json") await writeFile(dest, params.manifestText, "utf8");
      else await copyFile(join(params.sourceDir, rel), dest);
      await chmod(dest, rel === "git-push-hooks/pre-push" ? 0o555 : 0o444);
    }
    const stagedDigest = await computeSnapshotDigest(stagingDir);
    if (!stagedDigest.ok) throw new Error(`Staged shim snapshot invalid: ${stagedDigest.reason}`);
    const existing = existsSync(params.releaseDir) ? await computeSnapshotDigest(params.releaseDir) : null;
    if (existing?.ok === true && existing.digest === stagedDigest.digest) {
      await unlockTreeWritable(stagingDir);
      await rm(stagingDir, { recursive: true, force: true });
      return { digest: stagedDigest.digest, changed: false };
    }
    if (existsSync(params.releaseDir)) {
      const trashDir = join(params.shimsDir, "releases", `.trash-${params.version}-${rand}`);
      await rename(params.releaseDir, trashDir);
      try {
        await rename(stagingDir, params.releaseDir);
      } catch (err: unknown) {
        await rename(trashDir, params.releaseDir);
        throw err;
      }
      await unlockTreeWritable(trashDir);
      await rm(trashDir, { recursive: true, force: true });
    } else {
      await rename(stagingDir, params.releaseDir);
    }
    await fsyncDirectoryPath(join(params.shimsDir, "releases"));
    return { digest: stagedDigest.digest, changed: true };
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
  readonly nodeSourcePath?: string | null;
  readonly nodeVersion?: string | null;
  readonly probeNodeVersion?: (nodePath: string) => Promise<string | null>;
  readonly forceCopyNode?: boolean;
}

export interface InstallShimsFromSnapshotResult {
  readonly version: string;
  readonly nodeVersion: string;
  readonly digest: string;
  readonly releaseDir: string;
  readonly gitShimPath: string;
  readonly ghShimPath: string;
  readonly gitleaksPath: string;
  readonly nodeBinPath: string;
  readonly changed: boolean;
}

async function prepareRuntimeNodeAndManifest(
  options: InstallShimsFromSnapshotOptions,
  rawManifest: string,
): Promise<{ readonly realSrcNode: string; readonly nodeVersion: string; readonly manifestText: string }> {
  const nodeSourceCandidate = resolveSourceNodeCandidate(options);
  if (!existsSync(nodeSourceCandidate)) {
    throw new Error(`Bundled node binary not found for shim runtime: ${nodeSourceCandidate}`);
  }
  const realSrcNode = await realpath(nodeSourceCandidate);
  const nodeVersion = await resolveShimRuntimeNodeVersion({
    ...(options.nodeVersion !== undefined ? { explicitNodeVersion: options.nodeVersion } : {}),
    snapshotSourceDir: options.snapshotSourceDir,
    installRoot: options.installRoot,
    realSrcNode,
    ...(options.probeNodeVersion !== undefined ? { probeNodeVersion: options.probeNodeVersion } : {}),
  });
  const manifestText = await buildShimManifestWithNodeVersion(rawManifest, nodeVersion);
  return { realSrcNode, nodeVersion, manifestText };
}

async function renderAndWriteShimLaunchers(params: {
  readonly version: string;
  readonly digest: string;
  readonly releaseDir: string;
  readonly nodeBinPath: string;
  readonly gitleaksPath: string;
  readonly gitShimPath: string;
  readonly ghShimPath: string;
  readonly options: InstallShimsFromSnapshotOptions;
}): Promise<{ readonly changed: boolean; readonly gitText: string; readonly ghText: string }> {
  const renderParams: LauncherRenderParams = {
    version: params.version,
    digest: params.digest,
    bashBin: resolveBashBinary(params.options.envPath),
    nodeBin: params.nodeBinPath,
    realGit: await resolveRealSystemBinary("git", params.options.binDir, params.options.envPath),
    realGh: await resolveRealSystemBinary("gh", params.options.binDir, params.options.envPath),
    gitleaksBin: params.gitleaksPath,
    privateConfig: params.options.privateConfigPath,
    gitShimPath: params.gitShimPath,
    ghShimPath: params.ghShimPath,
    releaseDir: params.releaseDir,
  };
  const gitText = renderGitLauncherScript(renderParams, params.options.fastPathPolicy);
  const ghText = renderGhLauncherScript(renderParams);
  const gitChanged = await writeFileAtomicIfChanged(params.gitShimPath, gitText, 0o755);
  const ghChanged = await writeFileAtomicIfChanged(params.ghShimPath, ghText, 0o755);
  return { changed: gitChanged || ghChanged, gitText, ghText };
}

export async function installShimsFromSnapshot(
  options: InstallShimsFromSnapshotOptions,
): Promise<InstallShimsFromSnapshotResult> {
  const [gitShimPath, ghShimPath] = [join(options.binDir, "git"), join(options.binDir, "gh")];
  const [gitleaksPath, runtimeDir] = [join(options.shimsDir, "bin", "gitleaks"), join(options.shimsDir, "runtime")];
  const nodeBinPath = join(runtimeDir, "node");
  assertNotOwnerCopyInIsolatedRun({
    dirs: [options.shimsDir, runtimeDir],
    files: [gitShimPath, ghShimPath, gitleaksPath, nodeBinPath],
  });

  const srcDigestRes = await computeSnapshotDigest(options.snapshotSourceDir);
  if (!srcDigestRes.ok) throw new Error(`Shim snapshot invalid: ${srcDigestRes.reason}`);
  const rawManifest = await readFile(join(options.snapshotSourceDir, "manifest.json"), "utf8");
  const manifestRes = await verifyShimManifestJson(rawManifest);
  if (!manifestRes.ok) throw new Error(`Shim snapshot manifest.json invalid: ${manifestRes.reason}`);

  const { realSrcNode, nodeVersion, manifestText } = await prepareRuntimeNodeAndManifest(
    options,
    rawManifest,
  );
  const nodeChanged = await installRuntimeNodeAtomic({
    realSrcNode,
    runtimeNodePath: nodeBinPath,
    forceCopy: options.forceCopyNode === true,
  });
  const releaseDir = join(options.shimsDir, "releases", manifestRes.version);
  const snapOutcome = await stageAndCommitSnapshotAtomic({
    sourceDir: options.snapshotSourceDir,
    releaseDir,
    shimsDir: options.shimsDir,
    version: manifestRes.version,
    files: srcDigestRes.files,
    manifestText,
  });
  let changed = nodeChanged || snapOutcome.changed;
  if (options.gitleaksSourcePath !== null && existsSync(options.gitleaksSourcePath)) {
    changed = (await copyFileAtomicIfChanged(options.gitleaksSourcePath, gitleaksPath, 0o755)) || changed;
  }
  const launchers = await renderAndWriteShimLaunchers({
    version: manifestRes.version,
    digest: snapOutcome.digest,
    releaseDir,
    nodeBinPath,
    gitleaksPath,
    gitShimPath,
    ghShimPath,
    options,
  });
  changed = launchers.changed || changed;
  const expectedRecord: ShimInstallRecord = {
    version: 1,
    shims: {
      git: {
        path: gitShimPath,
        sha256: computeLauncherSha256(launchers.gitText),
        version: manifestRes.version,
        digest: snapOutcome.digest,
      },
      gh: {
        path: ghShimPath,
        sha256: computeLauncherSha256(launchers.ghText),
        version: manifestRes.version,
        digest: snapOutcome.digest,
      },
    },
  };
  const existingRecord = await readShimInstallRecord(options.shimsDir);
  if (!existingRecord.ok || !shimInstallRecordsEqual(existingRecord.record, expectedRecord)) {
    await writeShimInstallRecordAtomic(options.shimsDir, expectedRecord);
    changed = true;
  }
  return {
    version: manifestRes.version,
    nodeVersion,
    digest: snapOutcome.digest,
    releaseDir,
    gitShimPath,
    ghShimPath,
    gitleaksPath,
    nodeBinPath,
    changed,
  };
}
