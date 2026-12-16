import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, readdir, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  InstalledReleaseMetadataSchema,
  RELEASE_METADATA_FILENAME,
  RELEASE_PUBLIC_KEY_REPO_PATH,
  RELEASE_TARGETS,
  type ReleaseArtifactEntry,
  type ReleaseManifest,
  type ReleaseTarget,
} from "@orca-board/contract";
import { computeFileSha256AndSize, type TarSnapshotEntry } from "@orca-board/host-runtime";
import {
  RELEASE_THIRD_PARTY_NOTICES_FILENAME,
  THIRD_PARTY_NOTICES_REPO_PATH,
} from "../notices/third-party-notices.ts";
import { renderOrcaLauncherScript } from "../packaging/bundle.ts";
import { readGitFileAtCommit } from "../packaging/git-ops.ts";
import { resolveOfficialNodeBinaries, type ResolvedNodeBinary } from "../packaging/node-dist.ts";
import { exportCleanCommitAndStageApp } from "../packaging/staging.ts";
import { snapshotStrictTarGz } from "../packaging/tar-fs.ts";
import { parseEd25519SpkiPublicKey, type ParsedEd25519PublicKey } from "./crypto.ts";

const MAX_REPORTED_DIFFS = 10;
const SMALL_HASH_LIMIT = 256 * 1024;

interface RootTextHashes {
  readonly licenseSha256: string;
  readonly thirdPartyNoticesSha256: string;
  readonly launcherSha256: string;
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function hashFileFast(fullPath: string, size: number): Promise<string> {
  if (size <= SMALL_HASH_LIMIT) {
    return createHash("sha256").update(await readFile(fullPath)).digest("hex");
  }
  return (await computeFileSha256AndSize(fullPath)).sha256;
}

async function describeFsEntry(fullPath: string, rel: string): Promise<string> {
  const st = await lstat(fullPath);
  if (st.isSymbolicLink()) return `L:${await readlink(fullPath)}`;
  if (st.isDirectory()) return "D";
  if (st.isFile()) {
    const execBit = (st.mode & 0o111) !== 0 ? "x" : "-";
    return `F:${execBit}:${await hashFileFast(fullPath, st.size)}`;
  }
  throw new Error(`目录树包含非法文件类型：${rel}`);
}

function describeTarSnapshotEntry(entry: TarSnapshotEntry): string {
  if (entry.kind === "directory") return "D";
  if (entry.kind === "symlink") return `L:${entry.linkTarget}`;
  return `F:${entry.executable ? "x" : "-"}:${entry.sha256}`;
}

async function snapshotDirectoryTree(rootDir: string): Promise<ReadonlyMap<string, string>> {
  const snapshot = new Map<string, string>();
  const stack: string[] = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    const entries = await readdir(current, { withFileTypes: true });
    const described = await Promise.all(
      entries.map(async (entry) => {
        const fullPath = join(current, entry.name);
        const rel = relative(rootDir, fullPath).replaceAll("\\", "/");
        return { fullPath, rel, descriptor: await describeFsEntry(fullPath, rel) };
      }),
    );
    for (const item of described) {
      snapshot.set(item.rel, item.descriptor);
      if (item.descriptor === "D") stack.push(item.fullPath);
    }
  }
  return snapshot;
}

function collectTreeDiffs(
  expected: ReadonlyMap<string, string>,
  actual: ReadonlyMap<string, string>,
): readonly string[] {
  const diffs: string[] = [];
  for (const [rel, expectedVal] of expected) {
    if (diffs.length >= MAX_REPORTED_DIFFS) return diffs;
    const actualVal = actual.get(rel);
    if (actualVal === undefined) diffs.push(`缺少条目 ${rel}`);
    else if (actualVal !== expectedVal) {
      diffs.push(`条目不一致 ${rel}（期望 ${expectedVal}，实际 ${actualVal}）`);
    }
  }
  for (const rel of actual.keys()) {
    if (diffs.length >= MAX_REPORTED_DIFFS) return diffs;
    if (!expected.has(rel)) diffs.push(`多出未知条目 ${rel}`);
  }
  return diffs;
}

async function verifyCommitFilesMatchManifest(params: {
  readonly repoRoot: string;
  readonly manifest: ReleaseManifest;
  readonly pinnedPublicKey: ParsedEd25519PublicKey;
  readonly hasExplicitPublicKeyOverride: boolean;
}): Promise<{ readonly licenseText: string; readonly thirdPartyNoticesText: string }> {
  const { repoRoot, manifest } = params;
  const [commitNodeVersion, licenseText, thirdPartyNoticesText, commitPubPem] =
    await Promise.all([
      readGitFileAtCommit(repoRoot, manifest.commitSha, ".node-version"),
      readGitFileAtCommit(repoRoot, manifest.commitSha, "LICENSE"),
      readGitFileAtCommit(repoRoot, manifest.commitSha, THIRD_PARTY_NOTICES_REPO_PATH),
      params.hasExplicitPublicKeyOverride
        ? Promise.resolve(null)
        : readGitFileAtCommit(repoRoot, manifest.commitSha, RELEASE_PUBLIC_KEY_REPO_PATH),
    ]);
  if (commitNodeVersion === null || commitNodeVersion.trim() !== manifest.nodeVersion) {
    throw new Error(
      `目标提交 ${manifest.commitSha} 的 .node-version（${commitNodeVersion?.trim() ?? "缺失"}）与清单 nodeVersion（${manifest.nodeVersion}）不一致。`,
    );
  }
  if (licenseText === null) {
    throw new Error(`目标提交 ${manifest.commitSha} 缺少 LICENSE 文件。`);
  }
  if (thirdPartyNoticesText === null) {
    throw new Error(`目标提交 ${manifest.commitSha} 缺少 ${THIRD_PARTY_NOTICES_REPO_PATH}，已拒绝盖章。`);
  }
  if (!params.hasExplicitPublicKeyOverride) {
    if (commitPubPem === null) {
      throw new Error(`目标提交 ${manifest.commitSha} 缺少 ${RELEASE_PUBLIC_KEY_REPO_PATH}，已拒绝盖章。`);
    }
    if (parseEd25519SpkiPublicKey(commitPubPem).fingerprintHex !== params.pinnedPublicKey.fingerprintHex) {
      throw new Error(`目标提交 ${manifest.commitSha} 中的公钥指纹与当前主干固定公钥不一致，已拒绝盖章。`);
    }
  }
  return { licenseText, thirdPartyNoticesText };
}

async function buildExpectedTargetSnapshot(params: {
  readonly appSnapshot: ReadonlyMap<string, string>;
  readonly manifest: ReleaseManifest;
  readonly target: ReleaseTarget;
  readonly nodeBin: ResolvedNodeBinary;
  readonly rootTextHashes: RootTextHashes;
}): Promise<ReadonlyMap<string, string>> {
  const expected = new Map<string, string>([["app", "D"]]);
  for (const [rel, descriptor] of params.appSnapshot) expected.set(`app/${rel}`, descriptor);
  const [nodeHash, nodeLicenseHash] = await Promise.all([
    computeFileSha256AndSize(params.nodeBin.nodeBinPath),
    computeFileSha256AndSize(params.nodeBin.licensePath),
  ]);
  const validMeta = InstalledReleaseMetadataSchema.parse({
    schemaVersion: 1,
    version: params.manifest.version,
    releaseSeq: params.manifest.releaseSeq,
    tag: params.manifest.tag,
    commitSha: params.manifest.commitSha,
    target: params.target,
    nodeVersion: params.manifest.nodeVersion,
    builtAt: params.manifest.publishedAt,
  });
  expected.set("bin", "D");
  expected.set("bin/node", `F:x:${nodeHash.sha256}`);
  expected.set("bin/orca", `F:x:${params.rootTextHashes.launcherSha256}`);
  expected.set("LICENSE", `F:-:${params.rootTextHashes.licenseSha256}`);
  expected.set("NODE_LICENSE", `F:-:${nodeLicenseHash.sha256}`);
  expected.set(
    RELEASE_THIRD_PARTY_NOTICES_FILENAME,
    `F:-:${params.rootTextHashes.thirdPartyNoticesSha256}`,
  );
  expected.set(
    RELEASE_METADATA_FILENAME,
    `F:-:${sha256Text(`${JSON.stringify(validMeta, null, 2)}\n`)}`,
  );
  return expected;
}

async function verifySingleTargetArchiveTree(params: {
  readonly extractedSnapshot: ReadonlyMap<string, string>;
  readonly manifest: ReleaseManifest;
  readonly artifact: ReleaseArtifactEntry;
  readonly nodeBin: ResolvedNodeBinary;
  readonly appSnapshot: ReadonlyMap<string, string>;
  readonly rootTextHashes: RootTextHashes;
}): Promise<void> {
  const expected = await buildExpectedTargetSnapshot({
    appSnapshot: params.appSnapshot,
    manifest: params.manifest,
    target: params.artifact.target,
    nodeBin: params.nodeBin,
    rootTextHashes: params.rootTextHashes,
  });
  const diffs = collectTreeDiffs(expected, params.extractedSnapshot);
  if (diffs.length > 0) {
    throw new Error(
      `${params.artifact.filename} 解压内容与本机干净重建的提交产物不一致，已拒绝盲签：\n  - ${diffs.join("\n  - ")}`,
    );
  }
}

async function snapshotCandidateArchives(
  artifactsDir: string,
  artifacts: readonly ReleaseArtifactEntry[],
): Promise<ReadonlyMap<ReleaseTarget, ReadonlyMap<string, string>>> {
  const snapshots = new Map<ReleaseTarget, ReadonlyMap<string, string>>();
  await Promise.all(
    artifacts.map(async (artifact) => {
      const rawEntries = await snapshotStrictTarGz(join(artifactsDir, artifact.filename));
      const described = new Map<string, string>();
      for (const [rel, entry] of rawEntries) {
        described.set(rel, describeTarSnapshotEntry(entry));
      }
      snapshots.set(artifact.target, described);
    }),
  );
  return snapshots;
}

async function verifyAllTargetSnapshots(params: {
  readonly manifest: ReleaseManifest;
  readonly extractedSnapshots: ReadonlyMap<ReleaseTarget, ReadonlyMap<string, string>>;
  readonly nodeBinaries: ReadonlyMap<ReleaseTarget, ResolvedNodeBinary>;
  readonly appSnapshot: ReadonlyMap<string, string>;
  readonly licenseText: string;
  readonly thirdPartyNoticesText: string;
}): Promise<void> {
  const rootTextHashes: RootTextHashes = {
    licenseSha256: sha256Text(params.licenseText),
    thirdPartyNoticesSha256: sha256Text(params.thirdPartyNoticesText),
    launcherSha256: sha256Text(renderOrcaLauncherScript()),
  };
  await Promise.all(
    params.manifest.artifacts.map(async (artifact) => {
      const nodeBin = params.nodeBinaries.get(artifact.target);
      const extractedSnapshot = params.extractedSnapshots.get(artifact.target);
      if (nodeBin === undefined || extractedSnapshot === undefined) {
        throw new Error(`缺少目标 ${artifact.target} 的本地核验产物。`);
      }
      await verifySingleTargetArchiveTree({
        extractedSnapshot,
        manifest: params.manifest,
        artifact,
        nodeBin,
        appSnapshot: params.appSnapshot,
        rootTextHashes,
      });
    }),
  );
}

export async function verifyArtifactsMatchCleanCommitBuild(params: {
  readonly repoRoot: string;
  readonly artifactsDir: string;
  readonly manifest: ReleaseManifest;
  readonly pinnedPublicKey: ParsedEd25519PublicKey & { readonly filePath: string };
  readonly hasExplicitPublicKeyOverride: boolean;
  readonly localNodeBin?: string;
  readonly cacheDir?: string;
}): Promise<void> {
  const [{ licenseText, thirdPartyNoticesText }, candidateSnapshots] = await Promise.all([
    verifyCommitFilesMatchManifest({
      repoRoot: params.repoRoot,
      manifest: params.manifest,
      pinnedPublicKey: params.pinnedPublicKey,
      hasExplicitPublicKeyOverride: params.hasExplicitPublicKeyOverride,
    }),
    snapshotCandidateArchives(params.artifactsDir, params.manifest.artifacts),
  ]);

  const workDir = await mkdtemp(join(tmpdir(), "orca-sign-repro-"));
  try {
    const stagingAppDir = join(workDir, "ref-app");
    const [, nodeBinaries] = await Promise.all([
      exportCleanCommitAndStageApp({
        repoRoot: params.repoRoot,
        commitSha: params.manifest.commitSha,
        stagingAppDir,
        publicKeyPath: params.pinnedPublicKey.filePath,
      }),
      resolveOfficialNodeBinaries({
        nodeVersion: params.manifest.nodeVersion,
        targets: RELEASE_TARGETS,
        cacheDir: params.cacheDir ?? join(workDir, "node-cache"),
        ...(params.localNodeBin !== undefined
          ? { localNodeBin: params.localNodeBin, localLicensePath: join(params.repoRoot, "LICENSE") }
          : {}),
      }),
    ]);
    const appSnapshot = await snapshotDirectoryTree(stagingAppDir);
    await verifyAllTargetSnapshots({
      manifest: params.manifest,
      extractedSnapshots: candidateSnapshots,
      nodeBinaries,
      appSnapshot,
      licenseText,
      thirdPartyNoticesText,
    });
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
