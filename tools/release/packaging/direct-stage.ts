import { randomBytes } from "node:crypto";
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { InstalledReleaseMetadataSchema, RELEASE_METADATA_FILENAME, type InstalledReleaseMetadata, type ReleaseTarget } from "@orca-board/contract";
import { RELEASE_THIRD_PARTY_NOTICES_FILENAME, THIRD_PARTY_NOTICES_REPO_PATH } from "../notices/third-party-notices.ts";
import { formatUnknownError } from "../../quality/check-shared.ts";
import { readGitFileAtCommit } from "./git-ops.ts";
import { resolveOfficialNodeBinaries, type ResolvedNodeBinary } from "./node-dist.ts";
import { deriveStagedAppBuildId, renderOrcaLauncherScript } from "./staged-tree.ts";
import { exportCleanCommitAndStageApp } from "./staging.ts";

const HARDLINK_FALLBACK_CODES: ReadonlySet<string> = new Set(["EXDEV", "EPERM", "EACCES", "ENOTSUP", "EMLINK"]);

export type MaterializeMode = "hardlink" | "copy";

export interface LinkOrCopyFileDeps {
  readonly linkFn?: typeof link;
  readonly copyFileFn?: typeof copyFile;
}

export interface CommitRootTexts {
  readonly repoLicenseText: string;
  readonly thirdPartyNoticesText: string;
}

export interface StageReleaseTargetOptions {
  readonly repoRoot: string;
  readonly version: string;
  readonly releaseSeq: number;
  readonly tag: string;
  readonly commitSha: string;
  readonly nodeVersion: string;
  readonly publishedAt?: string;
  readonly stageDir: string;
  readonly publicKeyPath: string;
  readonly target: ReleaseTarget;
  readonly cacheDir?: string;
  readonly localNodeBin?: string;
  readonly stageApp?: typeof exportCleanCommitAndStageApp;
  readonly linkDeps?: LinkOrCopyFileDeps;
}

export interface StageReleaseTargetResult {
  readonly stageDir: string;
  readonly target: ReleaseTarget;
  readonly buildId: string;
  readonly metadata: InstalledReleaseMetadata;
  readonly nodeLinkMode: MaterializeMode;
}

function isErrnoCode(err: unknown, code: string): boolean {
  return err instanceof Error && "code" in err && err.code === code;
}

function isHardlinkFallbackError(err: unknown): boolean {
  return err instanceof Error && "code" in err && typeof err.code === "string" && HARDLINK_FALLBACK_CODES.has(err.code);
}

export function unwrapSettledResult<T>(result: PromiseSettledResult<T>): T {
  if (result.status === "fulfilled") return result.value;
  const reason: unknown = result.reason;
  throw reason instanceof Error ? reason : new Error(formatUnknownError(reason));
}

async function readRequiredCommitText(repoRoot: string, commitSha: string, repoRelPath: string): Promise<string> {
  const content = await readGitFileAtCommit(repoRoot, commitSha, repoRelPath);
  if (content === null) throw new Error(`目标提交 ${commitSha} 缺少 ${repoRelPath} 文件。`);
  return content;
}

export async function readCommitRootTexts(repoRoot: string, commitSha: string): Promise<CommitRootTexts> {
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

async function tryHardlinkIntoPlace(params: {
  readonly srcPath: string;
  readonly tmpPath: string;
  readonly destPath: string;
  readonly dir: string;
  readonly linkFn: typeof link;
}): Promise<boolean> {
  try {
    await params.linkFn(params.srcPath, params.tmpPath);
    await chmod(params.dir, 0o755);
    await rename(params.tmpPath, params.destPath);
    return true;
  } catch (err: unknown) {
    await rm(params.tmpPath, { force: true });
    if (!isHardlinkFallbackError(err)) throw err;
    return false;
  }
}

export async function linkOrCopyFileWithMode(params: {
  readonly srcPath: string;
  readonly destPath: string;
  readonly mode: number;
  readonly preferHardlink: boolean;
  readonly deps?: LinkOrCopyFileDeps;
}): Promise<MaterializeMode> {
  const srcInfo = await stat(params.srcPath);
  if (!srcInfo.isFile()) throw new Error(`源文件不是普通文件：${params.srcPath}`);
  const dir = dirname(params.destPath);
  await mkdir(dir, { recursive: true });
  const linkFn = params.deps?.linkFn ?? link;
  const copyFileFn = params.deps?.copyFileFn ?? copyFile;
  const tmpPath = join(dir, `.stage-node-${String(process.pid)}-${randomBytes(4).toString("hex")}.tmp`);
  try {
    if (params.preferHardlink && (srcInfo.mode & 0o777) === params.mode) {
      const linked = await tryHardlinkIntoPlace({ srcPath: params.srcPath, tmpPath, destPath: params.destPath, dir, linkFn });
      if (linked) return "hardlink";
    }
    await copyFileFn(params.srcPath, tmpPath);
    await chmod(tmpPath, params.mode);
    await rename(tmpPath, params.destPath);
    return "copy";
  } catch (err: unknown) {
    await rm(tmpPath, { force: true });
    throw err;
  }
}

export async function assembleTargetHeaderDir(params: {
  readonly targetDir: string;
  readonly nodeBinPath: string;
  readonly nodeLicensePath: string;
  readonly commitTexts: CommitRootTexts;
  readonly metadata: InstalledReleaseMetadata;
  readonly preferHardlinkNode?: boolean;
  readonly nodeLinkDeps?: LinkOrCopyFileDeps;
}): Promise<{ readonly metadata: InstalledReleaseMetadata; readonly nodeLinkMode: MaterializeMode }> {
  const validMeta = InstalledReleaseMetadataSchema.parse(params.metadata);
  const binDir = join(params.targetDir, "bin");
  await mkdir(binDir, { recursive: true });
  await chmod(params.targetDir, 0o755);
  await chmod(binDir, 0o755);
  const nodeLinkMode = await linkOrCopyFileWithMode({
    srcPath: params.nodeBinPath, destPath: join(binDir, "node"), mode: 0o755,
    preferHardlink: params.preferHardlinkNode ?? false,
    ...(params.nodeLinkDeps !== undefined ? { deps: params.nodeLinkDeps } : {}),
  });
  await writeFile(join(binDir, "orca"), renderOrcaLauncherScript(), "utf8");
  await chmod(join(binDir, "orca"), 0o755);
  await writeNonExecutableTextFile(join(params.targetDir, "LICENSE"), params.commitTexts.repoLicenseText);
  await copyFile(params.nodeLicensePath, join(params.targetDir, "NODE_LICENSE"));
  await chmod(join(params.targetDir, "NODE_LICENSE"), 0o644);
  await writeNonExecutableTextFile(join(params.targetDir, RELEASE_THIRD_PARTY_NOTICES_FILENAME), params.commitTexts.thirdPartyNoticesText);
  await writeNonExecutableTextFile(join(params.targetDir, RELEASE_METADATA_FILENAME), `${JSON.stringify(validMeta, null, 2)}\n`);
  return { metadata: validMeta, nodeLinkMode };
}

async function normalizeEntryPermissions(fullPath: string): Promise<boolean> {
  const st = await lstat(fullPath);
  if (st.isSymbolicLink()) return false;
  if (st.isDirectory()) {
    if ((st.mode & 0o7777) !== 0o755) await chmod(fullPath, 0o755);
    return true;
  }
  if (st.isFile()) {
    const targetMode = (st.mode & 0o111) !== 0 ? 0o755 : 0o644;
    if ((st.mode & 0o7777) !== targetMode) await chmod(fullPath, targetMode);
  }
  return false;
}

export async function normalizeDirectoryTreePermissions(rootDir: string): Promise<void> {
  const isRootDir = await normalizeEntryPermissions(rootDir);
  if (!isRootDir) return;
  const pending: string[] = [rootDir];
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    const names = await readdir(current);
    for (const name of names) {
      const fullPath = join(current, name);
      if (await normalizeEntryPermissions(fullPath)) {
        pending.push(fullPath);
      }
    }
  }
}

async function ensureEmptyOrAbsentDir(dirPath: string): Promise<void> {
  try {
    const info = await lstat(dirPath);
    if (!info.isDirectory()) {
      throw new Error(`直装目标路径已存在且不是目录：${dirPath}`);
    }
    const entries = await readdir(dirPath);
    if (entries.length > 0) {
      throw new Error(`直装目标目录必须不存在或为空：${dirPath}`);
    }
  } catch (err: unknown) {
    if (!isErrnoCode(err, "ENOENT")) throw err;
  }
}

async function resolveDirectStageNodeBinary(params: {
  readonly options: StageReleaseTargetOptions;
  readonly nodeCacheDir: string;
}): Promise<ResolvedNodeBinary> {
  const { options, nodeCacheDir } = params;
  if (options.localNodeBin !== undefined) {
    return { target: options.target, nodeBinPath: options.localNodeBin, licensePath: join(options.repoRoot, "LICENSE") };
  }
  const binaries = await resolveOfficialNodeBinaries({ nodeVersion: options.nodeVersion, targets: [options.target], cacheDir: nodeCacheDir });
  const resolved = binaries.get(options.target);
  if (resolved === undefined) throw new Error(`缺少目标 ${options.target} 的 Node 可执行文件。`);
  return resolved;
}

export async function stageReleaseTargetDir(options: StageReleaseTargetOptions): Promise<StageReleaseTargetResult> {
  await ensureEmptyOrAbsentDir(options.stageDir);
  const publishedAt = options.publishedAt ?? new Date().toISOString();
  const stageApp = options.stageApp ?? exportCleanCommitAndStageApp;
  const commitTexts = await readCommitRootTexts(options.repoRoot, options.commitSha);
  await mkdir(options.stageDir, { recursive: true });
  const stagingAppDir = join(options.stageDir, "app");
  const ownsNodeCache = options.localNodeBin === undefined && options.cacheDir === undefined;
  const nodeCacheDir = options.cacheDir ?? (ownsNodeCache ? await mkdtemp(join(tmpdir(), "orca-release-node-")) : options.stageDir);
  try {
    const [stageRes, nodeRes] = await Promise.allSettled([
      stageApp({ repoRoot: options.repoRoot, commitSha: options.commitSha, stagingAppDir, publicKeyPath: options.publicKeyPath }),
      resolveDirectStageNodeBinary({ options, nodeCacheDir }),
    ]);
    unwrapSettledResult(stageRes);
    const nodeBin = unwrapSettledResult(nodeRes);
    await normalizeDirectoryTreePermissions(stagingAppDir);
    const buildId = await deriveStagedAppBuildId(stagingAppDir);
    const { metadata, nodeLinkMode } = await assembleTargetHeaderDir({
      targetDir: options.stageDir, nodeBinPath: nodeBin.nodeBinPath, nodeLicensePath: nodeBin.licensePath, commitTexts,
      metadata: {
        schemaVersion: 1, version: options.version, releaseSeq: options.releaseSeq, tag: options.tag,
        commitSha: options.commitSha, target: options.target, nodeVersion: options.nodeVersion, builtAt: publishedAt, buildId,
      },
      preferHardlinkNode: options.localNodeBin !== undefined,
      ...(options.linkDeps !== undefined ? { nodeLinkDeps: options.linkDeps } : {}),
    });
    return { stageDir: options.stageDir, target: options.target, buildId, metadata, nodeLinkMode };
  } finally {
    if (ownsNodeCache) await rm(nodeCacheDir, { recursive: true, force: true });
  }
}
