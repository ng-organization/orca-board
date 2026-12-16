import { execFile } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  InstalledReleaseMetadataSchema,
  RELEASE_CHECKSUMS_FILENAME,
  RELEASE_MANIFEST_FILENAME,
  RELEASE_METADATA_FILENAME,
  RELEASE_TARGETS,
  formatReleaseArchiveFilename,
  formatReleaseChecksums,
  parseJson,
  resolveReleaseTarget,
  serializeReleaseManifest,
  type InstalledReleaseMetadata,
  type ReleaseArtifactEntry,
  type ReleaseManifest,
  type ReleaseTarget,
} from "@orca-board/contract";
import { ORCA_HOME_ENV, computeFileSha256AndSize } from "@orca-board/host-runtime";
import { z } from "zod";
import {
  RELEASE_THIRD_PARTY_NOTICES_FILENAME,
  THIRD_PARTY_NOTICES_REPO_PATH,
} from "../notices/third-party-notices.ts";
import { formatUnknownError } from "../../quality/check-shared.ts";
import { readGitFileAtCommit } from "./git-ops.ts";
import { resolveOfficialNodeBinaries, type ResolvedNodeBinary } from "./node-dist.ts";
import { exportCleanCommitAndStageApp, isExcludedFromReleaseCopy } from "./staging.ts";
import {
  collectDirectoryTarEntries,
  extractStrictTarGz,
  packEntriesToStrictTarGz,
  type CollectedTarTreeEntry,
} from "./tar-fs.ts";

export { isExcludedFromReleaseCopy };

const execFileAsync = promisify(execFile);

const SmokeVersionSchema = z.object({
  contractVersion: z.string().min(1),
});

export function renderOrcaLauncherScript(): string {
  return [
    "#!/bin/sh",
    "set -eu",
    'SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
    'exec "$SCRIPT_DIR/node" "$SCRIPT_DIR/../app/apps/cli/src/bin.ts" "$@"',
    "",
  ].join("\n");
}

async function smokeTestPackedArchive(archivePath: string): Promise<void> {
  const smokeDir = await mkdtemp(join(tmpdir(), "orca-release-smoke-"));
  try {
    await extractStrictTarGz(archivePath, smokeDir);
    const orcaBin = join(smokeDir, "bin", "orca");
    const { stdout } = await execFileAsync(orcaBin, ["--version"], {
      env: { PATH: "/usr/bin:/bin", HOME: smokeDir, [ORCA_HOME_ENV]: join(smokeDir, "orca-home") },
      timeout: 10_000,
    });
    parseJson(stdout, SmokeVersionSchema);
  } finally {
    await rm(smokeDir, { recursive: true, force: true });
  }
}

export interface PackageReleaseOptions {
  readonly repoRoot: string;
  readonly version: string;
  readonly releaseSeq: number;
  readonly tag: string;
  readonly commitSha: string;
  readonly nodeVersion: string;
  readonly publishedAt?: string;
  readonly outDir: string;
  readonly publicKeyPath: string;
  readonly cacheDir?: string;
  readonly localNodeBin?: string;
  readonly skipSmokeTest?: boolean;
  readonly stageApp?: typeof exportCleanCommitAndStageApp;
}

export interface PackageReleaseResult {
  readonly outDir: string;
  readonly manifest: ReleaseManifest;
  readonly manifestPath: string;
  readonly checksumsPath: string;
  readonly archivePaths: readonly string[];
}

interface CommitRootTexts {
  readonly repoLicenseText: string;
  readonly thirdPartyNoticesText: string;
}

function unwrapSettledResult<T>(result: PromiseSettledResult<T>): T {
  if (result.status === "fulfilled") {
    return result.value;
  }
  const reason: unknown = result.reason;
  throw reason instanceof Error ? reason : new Error(formatUnknownError(reason));
}

async function readRequiredCommitText(
  repoRoot: string,
  commitSha: string,
  repoRelPath: string,
): Promise<string> {
  const content = await readGitFileAtCommit(repoRoot, commitSha, repoRelPath);
  if (content === null) {
    throw new Error(`目标提交 ${commitSha} 缺少 ${repoRelPath} 文件。`);
  }
  return content;
}

async function readCommitRootTexts(repoRoot: string, commitSha: string): Promise<CommitRootTexts> {
  const [licenseResult, noticesResult] = await Promise.allSettled([
    readRequiredCommitText(repoRoot, commitSha, "LICENSE"),
    readRequiredCommitText(repoRoot, commitSha, THIRD_PARTY_NOTICES_REPO_PATH),
  ]);
  return {
    repoLicenseText: unwrapSettledResult(licenseResult),
    thirdPartyNoticesText: unwrapSettledResult(noticesResult),
  };
}

async function writeNonExecutableTextFile(filePath: string, content: string): Promise<void> {
  await writeFile(filePath, content, "utf8");
  await chmod(filePath, 0o644);
}

async function assembleTargetHeaderDir(params: {
  readonly targetDir: string;
  readonly nodeBinPath: string;
  readonly nodeLicensePath: string;
  readonly commitTexts: CommitRootTexts;
  readonly metadata: InstalledReleaseMetadata;
}): Promise<InstalledReleaseMetadata> {
  const validMeta = InstalledReleaseMetadataSchema.parse(params.metadata);
  const binDir = join(params.targetDir, "bin");
  await mkdir(binDir, { recursive: true });
  await copyFile(params.nodeBinPath, join(binDir, "node"));
  await chmod(join(binDir, "node"), 0o755);
  await writeFile(join(binDir, "orca"), renderOrcaLauncherScript(), "utf8");
  await chmod(join(binDir, "orca"), 0o755);
  await writeNonExecutableTextFile(join(params.targetDir, "LICENSE"), params.commitTexts.repoLicenseText);
  await copyFile(params.nodeLicensePath, join(params.targetDir, "NODE_LICENSE"));
  await chmod(join(params.targetDir, "NODE_LICENSE"), 0o644);
  await writeNonExecutableTextFile(
    join(params.targetDir, RELEASE_THIRD_PARTY_NOTICES_FILENAME),
    params.commitTexts.thirdPartyNoticesText,
  );
  await writeNonExecutableTextFile(
    join(params.targetDir, RELEASE_METADATA_FILENAME),
    `${JSON.stringify(validMeta, null, 2)}\n`,
  );
  return validMeta;
}

async function packSingleTargetArchive(params: {
  readonly target: ReleaseTarget;
  readonly nodeBinPath: string;
  readonly nodeLicensePath: string;
  readonly commitTexts: CommitRootTexts;
  readonly appEntries: readonly CollectedTarTreeEntry[];
  readonly bundleBaseDir: string;
  readonly outDir: string;
  readonly metadata: InstalledReleaseMetadata;
}): Promise<{ readonly entry: ReleaseArtifactEntry; readonly archivePath: string }> {
  const targetDir = join(params.bundleBaseDir, params.target);
  const validMeta = await assembleTargetHeaderDir({
    targetDir,
    nodeBinPath: params.nodeBinPath,
    nodeLicensePath: params.nodeLicensePath,
    commitTexts: params.commitTexts,
    metadata: params.metadata,
  });
  const topEntries = await collectDirectoryTarEntries(targetDir);
  const filename = formatReleaseArchiveFilename(validMeta.version, params.target);
  const archivePath = join(params.outDir, filename);
  await packEntriesToStrictTarGz([...topEntries, ...params.appEntries], archivePath);
  const { sha256, sizeBytes } = await computeFileSha256AndSize(archivePath);
  return {
    archivePath,
    entry: { target: params.target, filename, sha256, sizeBytes, nodeVersion: validMeta.nodeVersion },
  };
}

async function packAllTargets(params: {
  readonly options: PackageReleaseOptions;
  readonly publishedAt: string;
  readonly stagingAppDir: string;
  readonly bundleBaseDir: string;
  readonly commitTexts: CommitRootTexts;
  readonly nodeBinaries: ReadonlyMap<ReleaseTarget, ResolvedNodeBinary>;
}): Promise<{
  readonly artifacts: readonly ReleaseArtifactEntry[];
  readonly archivePaths: readonly string[];
}> {
  const hostTarget = resolveReleaseTarget(process.platform, process.arch);
  const appEntries = await collectDirectoryTarEntries(params.stagingAppDir, "app");
  const settledTargets = await Promise.allSettled(
    RELEASE_TARGETS.map(async (target) => {
      const nodeBin = params.nodeBinaries.get(target);
      if (nodeBin === undefined) throw new Error(`缺少目标 ${target} 的 Node 可执行文件。`);
      const packed = await packSingleTargetArchive({
        target,
        nodeBinPath: nodeBin.nodeBinPath,
        nodeLicensePath: nodeBin.licensePath,
        commitTexts: params.commitTexts,
        appEntries,
        bundleBaseDir: params.bundleBaseDir,
        outDir: params.options.outDir,
        metadata: {
          schemaVersion: 1,
          version: params.options.version,
          releaseSeq: params.options.releaseSeq,
          tag: params.options.tag,
          commitSha: params.options.commitSha,
          target,
          nodeVersion: params.options.nodeVersion,
          builtAt: params.publishedAt,
        },
      });
      if (params.options.skipSmokeTest !== true && target === hostTarget) {
        await smokeTestPackedArchive(packed.archivePath);
      }
      return packed;
    }),
  );
  const packedList = settledTargets.map((item) => unwrapSettledResult(item));
  return {
    artifacts: packedList.map((item) => item.entry),
    archivePaths: packedList.map((item) => item.archivePath),
  };
}

async function prepareReleaseWorkDir(params: {
  readonly options: PackageReleaseOptions;
  readonly stageApp: typeof exportCleanCommitAndStageApp;
  readonly workDir: string;
  readonly stagingAppDir: string;
}): Promise<ReadonlyMap<ReleaseTarget, ResolvedNodeBinary>> {
  const { options, stageApp, workDir, stagingAppDir } = params;
  const [stageResult, nodeBinariesResult, outDirResult] = await Promise.allSettled([
    stageApp({
      repoRoot: options.repoRoot,
      commitSha: options.commitSha,
      stagingAppDir,
      publicKeyPath: options.publicKeyPath,
    }),
    resolveOfficialNodeBinaries({
      nodeVersion: options.nodeVersion,
      targets: RELEASE_TARGETS,
      cacheDir: options.cacheDir ?? join(workDir, "node-cache"),
      ...(options.localNodeBin !== undefined
        ? { localNodeBin: options.localNodeBin, localLicensePath: join(options.repoRoot, "LICENSE") }
        : {}),
    }),
    mkdir(options.outDir, { recursive: true }),
  ]);
  unwrapSettledResult(stageResult);
  const nodeBinaries = unwrapSettledResult(nodeBinariesResult);
  unwrapSettledResult(outDirResult);
  return nodeBinaries;
}

export async function packageReleaseTargets(
  options: PackageReleaseOptions,
): Promise<PackageReleaseResult> {
  const publishedAt = options.publishedAt ?? new Date().toISOString();
  const stageApp = options.stageApp ?? exportCleanCommitAndStageApp;
  const commitTexts = await readCommitRootTexts(options.repoRoot, options.commitSha);
  const workDir = await mkdtemp(join(tmpdir(), "orca-release-build-"));
  try {
    const stagingAppDir = join(workDir, "app");
    const nodeBinaries = await prepareReleaseWorkDir({
      options,
      stageApp,
      workDir,
      stagingAppDir,
    });
    const { artifacts, archivePaths } = await packAllTargets({
      options,
      publishedAt,
      stagingAppDir,
      bundleBaseDir: join(workDir, "bundles"),
      commitTexts,
      nodeBinaries,
    });
    const manifest: ReleaseManifest = {
      schemaVersion: 1,
      version: options.version,
      releaseSeq: options.releaseSeq,
      tag: options.tag,
      commitSha: options.commitSha,
      publishedAt,
      nodeVersion: options.nodeVersion,
      artifacts: [...artifacts],
    };
    const manifestPath = join(options.outDir, RELEASE_MANIFEST_FILENAME);
    const checksumsPath = join(options.outDir, RELEASE_CHECKSUMS_FILENAME);
    await writeFile(manifestPath, serializeReleaseManifest(manifest), "utf8");
    await writeFile(checksumsPath, formatReleaseChecksums(manifest), "utf8");
    return { outDir: options.outDir, manifest, manifestPath, checksumsPath, archivePaths };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

export async function readRepoNodeVersion(repoRoot: string): Promise<string> {
  return (await readFile(join(repoRoot, ".node-version"), "utf8")).trim();
}
