import { execFile } from "node:child_process";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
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
import {
  ORCA_HOME_ENV,
  computeFileSha256AndSize,
} from "@orca-board/host-runtime";
import { z } from "zod";
import {
  RELEASE_THIRD_PARTY_NOTICES_FILENAME,
  THIRD_PARTY_NOTICES_REPO_PATH,
} from "../notices/third-party-notices.ts";
import {
  resolveOfficialNodeBinaries,
  type ResolvedNodeBinary,
} from "./node-dist.ts";
import {
  exportCleanCommitAndStageApp,
  isExcludedFromReleaseCopy,
} from "./staging.ts";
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
      env: {
        PATH: "/usr/bin:/bin",
        HOME: smokeDir,
        [ORCA_HOME_ENV]: join(smokeDir, "orca-home"),
      },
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
}

export interface PackageReleaseResult {
  readonly outDir: string;
  readonly manifest: ReleaseManifest;
  readonly manifestPath: string;
  readonly checksumsPath: string;
  readonly archivePaths: readonly string[];
}

async function assembleTargetHeaderDir(params: {
  readonly targetDir: string;
  readonly nodeBinPath: string;
  readonly nodeLicensePath: string;
  readonly repoLicensePath: string;
  readonly thirdPartyNoticesPath: string;
  readonly metadata: InstalledReleaseMetadata;
}): Promise<InstalledReleaseMetadata> {
  const validMeta = InstalledReleaseMetadataSchema.parse(params.metadata);
  const binDir = join(params.targetDir, "bin");
  await mkdir(binDir, { recursive: true });
  await copyFile(params.nodeBinPath, join(binDir, "node"));
  await chmod(join(binDir, "node"), 0o755);
  await writeFile(join(binDir, "orca"), renderOrcaLauncherScript(), "utf8");
  await chmod(join(binDir, "orca"), 0o755);
  await copyFile(params.repoLicensePath, join(params.targetDir, "LICENSE"));
  await copyFile(params.nodeLicensePath, join(params.targetDir, "NODE_LICENSE"));
  await copyFile(
    params.thirdPartyNoticesPath,
    join(params.targetDir, RELEASE_THIRD_PARTY_NOTICES_FILENAME),
  );
  await writeFile(
    join(params.targetDir, RELEASE_METADATA_FILENAME),
    `${JSON.stringify(validMeta, null, 2)}\n`,
    "utf8",
  );
  return validMeta;
}

async function packSingleTargetArchive(params: {
  readonly target: ReleaseTarget;
  readonly nodeBinPath: string;
  readonly nodeLicensePath: string;
  readonly repoLicensePath: string;
  readonly thirdPartyNoticesPath: string;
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
    repoLicensePath: params.repoLicensePath,
    thirdPartyNoticesPath: params.thirdPartyNoticesPath,
    metadata: params.metadata,
  });
  const topEntries = await collectDirectoryTarEntries(targetDir);
  const filename = formatReleaseArchiveFilename(validMeta.version, params.target);
  const archivePath = join(params.outDir, filename);
  await packEntriesToStrictTarGz([...topEntries, ...params.appEntries], archivePath);
  const { sha256, sizeBytes } = await computeFileSha256AndSize(archivePath);
  return {
    archivePath,
    entry: {
      target: params.target,
      filename,
      sha256,
      sizeBytes,
      nodeVersion: validMeta.nodeVersion,
    },
  };
}

async function packAllTargets(params: {
  readonly options: PackageReleaseOptions;
  readonly publishedAt: string;
  readonly stagingAppDir: string;
  readonly bundleBaseDir: string;
  readonly nodeBinaries: ReadonlyMap<ReleaseTarget, ResolvedNodeBinary>;
}): Promise<{
  readonly artifacts: readonly ReleaseArtifactEntry[];
  readonly archivePaths: readonly string[];
}> {
  const hostTarget = resolveReleaseTarget(process.platform, process.arch);
  const appEntries = await collectDirectoryTarEntries(params.stagingAppDir, "app");
  const packedList = await Promise.all(
    RELEASE_TARGETS.map(async (target) => {
      const nodeBin = params.nodeBinaries.get(target);
      if (nodeBin === undefined) {
        throw new Error(`缺少目标 ${target} 的 Node 可执行文件。`);
      }
      const packed = await packSingleTargetArchive({
        target,
        nodeBinPath: nodeBin.nodeBinPath,
        nodeLicensePath: nodeBin.licensePath,
        repoLicensePath: join(params.options.repoRoot, "LICENSE"),
        thirdPartyNoticesPath: join(
          params.options.repoRoot,
          THIRD_PARTY_NOTICES_REPO_PATH,
        ),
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
  return {
    artifacts: packedList.map((item) => item.entry),
    archivePaths: packedList.map((item) => item.archivePath),
  };
}

export async function packageReleaseTargets(
  options: PackageReleaseOptions,
): Promise<PackageReleaseResult> {
  const publishedAt = options.publishedAt ?? new Date().toISOString();
  const workDir = await mkdtemp(join(tmpdir(), "orca-release-build-"));
  try {
    const stagingAppDir = join(workDir, "app");
    const [, nodeBinaries] = await Promise.all([
      exportCleanCommitAndStageApp({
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
          ? {
              localNodeBin: options.localNodeBin,
              localLicensePath: join(options.repoRoot, "LICENSE"),
            }
          : {}),
      }),
      mkdir(options.outDir, { recursive: true }),
    ]);
    const { artifacts, archivePaths } = await packAllTargets({
      options,
      publishedAt,
      stagingAppDir,
      bundleBaseDir: join(workDir, "bundles"),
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
