import { randomBytes } from "node:crypto";
import { chmod, mkdir, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  assertNotOwnerCopyInIsolatedRun,
  computeLauncherSha256,
  installRuntimeNodeAtomic,
  normalizeToolVersion,
  writeShimInstallRecordAtomic,
} from "@orca-board/host-runtime";
import { isEnoentError } from "../../quality/check-shared.ts";
import {
  resolveAllInstallPaths,
  type InstallShimsParams,
  type ResolvedInstallPaths,
} from "./shim-installer-paths.ts";
import {
  renderGhLauncherScript,
  renderGitLauncherScript,
} from "./shim-installer-render.ts";
import {
  computeSnapshotDigest,
  unlockTreeWritable,
  verifySnapshotReadonlyPermissions,
} from "./shim-integrity.ts";
import {
  migrateLegacyShimsIfNeeded,
  type LegacyMigrationOutcome,
} from "./shim-location-migration.ts";
import { buildNestedGitDir } from "./nested-git-dir.ts";
import { bundleShimSnapshotToDir } from "./shim-snapshot-bundle.ts";
import { captureCommand } from "../scan/types.ts";

const MAX_KEPT_RELEASES = 5;

export type { InstallShimsParams };

export interface InstallShimsResult {
  readonly version: string;
  readonly digest: string;
  readonly sourceCommit: string | null;
  readonly installDir: string;
  readonly releaseDir: string;
  readonly currentLinkPath: string;
  readonly gitShimPath: string;
  readonly ghShimPath: string;
  readonly legacyMigration: LegacyMigrationOutcome;
  readonly resolvedPaths: {
    readonly bashBin: string;
    readonly nodeBin: string;
    readonly realGit: string;
    readonly realGh: string;
    readonly gitleaksBin: string;
    readonly privateConfig: string;
  };
}

async function writeAtomicFile(targetPath: string, content: string, mode: number): Promise<void> {
  const suffix = `${String(process.pid)}-${randomBytes(4).toString("hex")}`;
  const tempPath = `${targetPath}.orca-tmp-${suffix}`;
  await writeFile(tempPath, content, { encoding: "utf8", mode });
  await chmod(tempPath, mode);
  await rename(tempPath, targetPath);
}

async function writeAtomicSymlink(linkPath: string, target: string): Promise<void> {
  const suffix = `${String(process.pid)}-${randomBytes(4).toString("hex")}`;
  const tempLink = `${linkPath}.orca-tmp-${suffix}`;
  await symlink(target, tempLink);
  await rename(tempLink, linkPath);
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath);
    return true;
  } catch (err: unknown) {
    if (isEnoentError(err)) return false;
    throw err;
  }
}

async function removeTreeSafely(targetDir: string): Promise<void> {
  await unlockTreeWritable(targetDir);
  await rm(targetDir, { recursive: true, force: true });
}

async function swapDamagedReleaseAtomically(
  stagingDir: string,
  releaseDir: string,
  releasesRoot: string,
  version: string,
): Promise<void> {
  const trashDir = join(
    releasesRoot,
    `.trash-${version}-${String(process.pid)}-${randomBytes(4).toString("hex")}`,
  );
  await rename(releaseDir, trashDir);
  try {
    await rename(stagingDir, releaseDir);
  } catch (err: unknown) {
    await rename(trashDir, releaseDir);
    throw err;
  }
  await removeTreeSafely(trashDir);
}

async function commitStagedRelease(params: {
  readonly stagingDir: string;
  readonly releaseDir: string;
  readonly releasesRoot: string;
  readonly version: string;
  readonly expectedDigest: string;
}): Promise<void> {
  if (!(await pathExists(params.releaseDir))) {
    await rename(params.stagingDir, params.releaseDir);
    return;
  }
  const existingDigest = await computeSnapshotDigest(params.releaseDir);
  const existingReadonly = await verifySnapshotReadonlyPermissions(params.releaseDir);
  if (existingDigest.ok && existingDigest.digest === params.expectedDigest && existingReadonly) {
    await removeTreeSafely(params.stagingDir);
    return;
  }
  await swapDamagedReleaseAtomically(
    params.stagingDir,
    params.releaseDir,
    params.releasesRoot,
    params.version,
  );
}

async function pruneOldReleases(releasesRoot: string, activeVersion: string): Promise<void> {
  const entries = await readdir(releasesRoot, { withFileTypes: true });
  const candidates: Array<{ readonly name: string; readonly mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === activeVersion) continue;
    const info = await stat(join(releasesRoot, entry.name));
    candidates.push({ name: entry.name, mtimeMs: info.mtimeMs });
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const stale of candidates.slice(MAX_KEPT_RELEASES - 1)) {
    await removeTreeSafely(join(releasesRoot, stale.name));
  }
}

async function resolveNodeBinaryVersion(
  realSrcNode: string,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  const currentExecReal = await realpath(process.execPath);
  if (realSrcNode === currentExecReal) {
    return normalizeToolVersion(process.versions.node);
  }
  const probed = await captureCommand(realSrcNode, ["--version"], cwd, env);
  if (probed.exitCode !== 0) {
    throw new Error(
      `无法探测目标 Node 版本（${realSrcNode} --version 退出码 ${String(probed.exitCode)}）：${probed.stderr.trim()}`,
    );
  }
  const normalized = normalizeToolVersion(probed.stdout);
  if (normalized.length === 0) {
    throw new Error(
      `无法解析目标 Node 版本输出（${realSrcNode} --version）：${probed.stdout.trim()}`,
    );
  }
  return normalized;
}

async function stageReleaseSnapshot(params: {
  readonly paths: ResolvedInstallPaths;
  readonly releasesRoot: string;
  readonly nodeVersion: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<{
  readonly version: string;
  readonly digest: string;
  readonly sourceCommit: string | null;
  readonly releaseDir: string;
}> {
  const { paths, releasesRoot, nodeVersion, env } = params;
  const stagingDir = join(
    releasesRoot,
    `.staging-${String(process.pid)}-${randomBytes(4).toString("hex")}`,
  );
  await mkdir(stagingDir, { recursive: true });
  try {
    const rev = await captureCommand(
      paths.realGit,
      ["rev-parse", "--short=8", "HEAD"],
      paths.sourceRoot,
      env,
    );
    const sourceCommit =
      rev.exitCode === 0 && rev.stdout.trim().length > 0 ? rev.stdout.trim() : null;
    const bundled = await bundleShimSnapshotToDir({
      sourceRoot: paths.sourceRoot,
      stagingDir,
      bashBin: paths.bashBin,
      sourceCommit,
      nodeVersion,
      lockReadonly: true,
    });
    const releaseDir = join(releasesRoot, bundled.version);
    await commitStagedRelease({
      stagingDir,
      releaseDir,
      releasesRoot,
      version: bundled.version,
      expectedDigest: bundled.digest,
    });
    return {
      version: bundled.version,
      digest: bundled.digest,
      sourceCommit,
      releaseDir,
    };
  } catch (err: unknown) {
    await removeTreeSafely(stagingDir);
    throw err;
  }
}

async function writeLaunchersAndCurrentPointer(params: {
  readonly paths: ResolvedInstallPaths;
  readonly runtimeNodePath: string;
  readonly version: string;
  readonly digest: string;
  readonly releaseDir: string;
  readonly releasesRoot: string;
}): Promise<{ readonly gitShimPath: string; readonly ghShimPath: string; readonly currentLinkPath: string }> {
  const gitShimPath = join(params.paths.binDir, "git");
  const ghShimPath = join(params.paths.binDir, "gh");
  const renderParams = {
    version: params.version,
    digest: params.digest,
    bashBin: params.paths.bashBin,
    nodeBin: params.runtimeNodePath,
    realGit: params.paths.realGit,
    realGh: params.paths.realGh,
    gitleaksBin: params.paths.gitleaksBin,
    privateConfig: params.paths.privateConfig,
    gitShimPath,
    ghShimPath,
    releaseDir: params.releaseDir,
  };
  const gitContent = renderGitLauncherScript(renderParams);
  const ghContent = renderGhLauncherScript(renderParams);
  await writeAtomicFile(gitShimPath, gitContent, 0o755);
  await writeAtomicFile(ghShimPath, ghContent, 0o755);
  await writeShimInstallRecordAtomic(params.paths.installDir, {
    version: 1,
    shims: {
      git: {
        path: gitShimPath,
        sha256: computeLauncherSha256(gitContent),
        version: params.version,
        digest: params.digest,
      },
      gh: {
        path: ghShimPath,
        sha256: computeLauncherSha256(ghContent),
        version: params.version,
        digest: params.digest,
      },
    },
  });
  const currentLinkPath = join(params.paths.installDir, "current");
  await writeAtomicSymlink(currentLinkPath, join("releases", params.version));
  await pruneOldReleases(params.releasesRoot, params.version);
  return { gitShimPath, ghShimPath, currentLinkPath };
}

export async function installShims(params: InstallShimsParams = {}): Promise<InstallShimsResult> {
  const env = params.env ?? process.env;
  const cwd = params.cwd ?? process.cwd();
  const paths = await resolveAllInstallPaths(params);
  const releasesRoot = join(paths.installDir, "releases");
  const nestedGitRoot = join(paths.installDir, "nested-git");
  const runtimeDir = join(paths.installDir, "runtime");
  const runtimeNodePath = join(runtimeDir, "node");
  assertNotOwnerCopyInIsolatedRun({
    dirs: [paths.installDir, releasesRoot, nestedGitRoot, runtimeDir],
    files: [join(paths.binDir, "git"), join(paths.binDir, "gh"), runtimeNodePath],
  });

  await mkdir(releasesRoot, { recursive: true });
  await chmod(paths.installDir, 0o755);
  await chmod(releasesRoot, 0o755);
  await mkdir(paths.binDir, { recursive: true });

  const realSrcNode = await realpath(paths.nodeBin);
  const nodeVersion = await resolveNodeBinaryVersion(realSrcNode, cwd, env);
  await installRuntimeNodeAtomic({ realSrcNode, runtimeNodePath, forceCopy: false });

  const staged = await stageReleaseSnapshot({ paths, releasesRoot, nodeVersion, env });
  const { gitShimPath, ghShimPath, currentLinkPath } = await writeLaunchersAndCurrentPointer({
    paths,
    runtimeNodePath,
    version: staged.version,
    digest: staged.digest,
    releaseDir: staged.releaseDir,
    releasesRoot,
  });
  await buildNestedGitDir({
    realGit: paths.realGit,
    shim: gitShimPath,
    targetDir: join(nestedGitRoot, staged.version),
  });
  await pruneOldReleases(nestedGitRoot, staged.version);
  const legacyMigration = await migrateLegacyShimsIfNeeded({
    legacyDir: paths.legacyInstallDir,
    installDir: paths.installDir,
    isDefaultBinDir: paths.isDefaultBinDir,
  });

  return {
    version: staged.version,
    digest: staged.digest,
    sourceCommit: staged.sourceCommit,
    installDir: paths.installDir,
    releaseDir: staged.releaseDir,
    currentLinkPath,
    gitShimPath,
    ghShimPath,
    legacyMigration,
    resolvedPaths: {
      bashBin: paths.bashBin,
      nodeBin: runtimeNodePath,
      realGit: paths.realGit,
      realGh: paths.realGh,
      gitleaksBin: paths.gitleaksBin,
      privateConfig: paths.privateConfig,
    },
  };
}
