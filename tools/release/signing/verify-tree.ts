import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RELEASE_PUBLIC_KEY_REPO_PATH,
  RELEASE_TARGETS,
  type ReleaseArtifactEntry,
  type ReleaseManifest,
  type ReleaseTarget,
} from "@orca-board/contract";
import { THIRD_PARTY_NOTICES_REPO_PATH } from "../notices/third-party-notices.ts";
import { deriveStagedAppBuildId, renderOrcaLauncherScript } from "../packaging/bundle.ts";
import { unwrapSettledResult } from "../packaging/direct-stage.ts";
import { readGitFileAtCommit } from "../packaging/git-ops.ts";
import { resolveOfficialNodeBinaries, type ResolvedNodeBinary } from "../packaging/node-dist.ts";
import { exportCleanCommitAndStageApp } from "../packaging/staging.ts";
import { parseEd25519SpkiPublicKey, type ParsedEd25519PublicKey } from "./crypto.ts";
import {
  buildExpectedTargetSnapshot,
  collectTreeDiffs,
  sha256Text,
  snapshotCandidateArchives,
  snapshotDirectoryTree,
  type RootTextHashes,
} from "./verify-tree-snapshot.ts";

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

async function verifySingleTargetArchiveTree(params: {
  readonly extractedSnapshot: ReadonlyMap<string, string>;
  readonly manifest: ReleaseManifest;
  readonly artifact: ReleaseArtifactEntry;
  readonly buildId: string;
  readonly nodeBin: ResolvedNodeBinary;
  readonly appSnapshot: ReadonlyMap<string, string>;
  readonly rootTextHashes: RootTextHashes;
}): Promise<void> {
  const expected = await buildExpectedTargetSnapshot({
    appSnapshot: params.appSnapshot,
    manifest: params.manifest,
    target: params.artifact.target,
    buildId: params.buildId,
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

async function verifyAllTargetSnapshots(params: {
  readonly manifest: ReleaseManifest;
  readonly buildId: string;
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
        buildId: params.buildId,
        nodeBin,
        appSnapshot: params.appSnapshot,
        rootTextHashes,
      });
    }),
  );
}

interface VerifyArtifactsParams {
  readonly repoRoot: string;
  readonly artifactsDir: string;
  readonly manifest: ReleaseManifest;
  readonly pinnedPublicKey: ParsedEd25519PublicKey & { readonly filePath: string };
  readonly hasExplicitPublicKeyOverride: boolean;
  readonly localNodeBin?: string;
  readonly cacheDir?: string;
  readonly stageApp?: typeof exportCleanCommitAndStageApp;
}

async function stageReferenceAppAndNode(params: {
  readonly options: VerifyArtifactsParams;
  readonly workDir: string;
  readonly stagingAppDir: string;
}): Promise<ReadonlyMap<ReleaseTarget, ResolvedNodeBinary>> {
  const { options, workDir, stagingAppDir } = params;
  const stageApp = options.stageApp ?? exportCleanCommitAndStageApp;
  // 两件事都在往 workDir 里写：都停了才能往下走到清理，不然删目录的 ENOTEMPTY 会盖住真原因（#1323）。
  // 做应用目录失败就叫停下载，不然下载一直不回来时，这里也一直等不完。
  const nodeDownload = new AbortController();
  const [stageResult, nodeBinariesResult] = await Promise.allSettled([
    stageApp({
      repoRoot: options.repoRoot,
      commitSha: options.manifest.commitSha,
      stagingAppDir,
      publicKeyPath: options.pinnedPublicKey.filePath,
    }).catch((err: unknown) => {
      nodeDownload.abort();
      throw err;
    }),
    resolveOfficialNodeBinaries({
      signal: nodeDownload.signal,
      nodeVersion: options.manifest.nodeVersion,
      targets: RELEASE_TARGETS,
      cacheDir: options.cacheDir ?? join(workDir, "node-cache"),
      ...(options.localNodeBin !== undefined
        ? { localNodeBin: options.localNodeBin, localLicensePath: join(options.repoRoot, "LICENSE") }
        : {}),
    }),
  ]);
  unwrapSettledResult(stageResult);
  return unwrapSettledResult(nodeBinariesResult);
}

export async function verifyArtifactsMatchCleanCommitBuild(params: VerifyArtifactsParams): Promise<void> {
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
    const nodeBinaries = await stageReferenceAppAndNode({ options: params, workDir, stagingAppDir });
    const [appSnapshot, buildId] = await Promise.all([
      snapshotDirectoryTree(stagingAppDir),
      deriveStagedAppBuildId(stagingAppDir),
    ]);
    await verifyAllTargetSnapshots({
      manifest: params.manifest,
      buildId,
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
