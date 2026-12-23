import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  RELEASE_CHECKSUMS_FILENAME,
  RELEASE_REPOSITORY,
  RELEASE_TARGETS,
  formatReleaseArchiveFilename,
  parseReleaseTagToVersion,
} from "@orca-board/contract";
import { RELEASE_INSTALL_SCRIPT_FILENAME } from "../packaging/install-script.ts";
import type { exportCleanCommitAndStageApp } from "../packaging/staging.ts";
import { readAndValidatePinnedPublicKey } from "./crypto.ts";
import {
  assertTargetDraftReleaseReady,
  findHighestPublishedReleaseSeq,
  listAllGitHubReleases,
  resolveGitCommitSha,
  verifyCommitOnMainBranch,
} from "./github-release.ts";
import { runReleaseSignDirectory, type RunSignResult } from "./sign-ops.ts";
import type { PassphrasePromptFn } from "./tty-prompt.ts";

const execFileAsync = promisify(execFile);

export interface RunSignGitHubTagOptions {
  readonly repoRoot: string;
  readonly tag: string;
  readonly repo?: string;
  readonly privateKeyPath?: string;
  readonly publicKeyPath?: string;
  readonly publish?: boolean;
  readonly mainRef?: string;
  readonly localNodeBin?: string;
  readonly cacheDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly promptPassphrase?: PassphrasePromptFn;
  /** 只给代码调用用：换掉盖章前核对用的参照应用目录怎么来；照样逐文件核对。不传就从干净提交重新构建。 */
  readonly stageApp?: typeof exportCleanCommitAndStageApp;
  readonly tokenOverride?: string;
  readonly fetchImpl?: typeof fetch;
  readonly downloadAssets?: (tag: string, repo: string, destDir: string) => Promise<void>;
  readonly verifyAttestation?: (filePath: string, repo: string) => Promise<void>;
  readonly uploadSignature?: (tag: string, repo: string, sigPath: string) => Promise<void>;
  readonly publishRelease?: (tag: string, repo: string) => Promise<void>;
}

async function validateReleaseTagOnMain(
  repoRoot: string,
  tag: string,
  mainRef?: string,
): Promise<{ readonly version: string; readonly commitSha: string }> {
  const version = parseReleaseTagToVersion(tag);
  if (version === null) {
    throw new Error(`非法发版标签 "${tag}"，必须是 vX.Y.Z 格式。`);
  }
  const commitSha = await resolveGitCommitSha(repoRoot, `refs/tags/${tag}`);
  const mainCheck = await verifyCommitOnMainBranch({
    cwd: repoRoot,
    commitSha,
    ...(mainRef !== undefined ? { mainRef } : {}),
  });
  if (!mainCheck.ok) {
    throw new Error(mainCheck.reason);
  }
  return { version, commitSha };
}

async function defaultDownloadAssets(
  tag: string,
  repo: string,
  destDir: string,
): Promise<void> {
  await execFileAsync("gh", [
    "release",
    "download",
    tag,
    "--repo",
    repo,
    "--dir",
    destDir,
  ]);
}

async function defaultVerifyAttestation(
  filePath: string,
  repo: string,
): Promise<void> {
  await execFileAsync("gh", [
    "attestation",
    "verify",
    filePath,
    "--repo",
    repo,
    "--signer-workflow",
    `${repo}/.github/workflows/release.yml`,
  ]);
}

async function defaultUploadSignature(
  tag: string,
  repo: string,
  sigPath: string,
): Promise<void> {
  await execFileAsync("gh", ["release", "upload", tag, sigPath, "--repo", repo]);
}

async function defaultPublishRelease(tag: string, repo: string): Promise<void> {
  await execFileAsync("gh", [
    "release",
    "edit",
    tag,
    "--repo",
    repo,
    "--draft=false",
  ]);
}

async function resolveGitHubToken(tokenOverride?: string): Promise<string> {
  if (tokenOverride !== undefined) return tokenOverride;
  const { stdout } = await execFileAsync("gh", ["auth", "token"]);
  return stdout.trim();
}

async function verifyDownloadedAttestations(params: {
  readonly workDir: string;
  readonly version: string;
  readonly repo: string;
  readonly verifyAttestation: (filePath: string, repo: string) => Promise<void>;
}): Promise<void> {
  const targets = [
    ...RELEASE_TARGETS.map((t) => formatReleaseArchiveFilename(params.version, t)),
    RELEASE_CHECKSUMS_FILENAME,
    RELEASE_INSTALL_SCRIPT_FILENAME,
  ];
  for (const filename of targets) {
    await params.verifyAttestation(join(params.workDir, filename), params.repo);
  }
}

function buildSignDirectoryOptions(
  options: RunSignGitHubTagOptions,
  workDir: string,
  highestSeq: number,
  env: Readonly<Record<string, string | undefined>>,
) {
  return {
    repoRoot: options.repoRoot,
    artifactsDir: workDir,
    minPreviousSeq: highestSeq,
    ...(options.privateKeyPath !== undefined
      ? { privateKeyPath: options.privateKeyPath }
      : {}),
    ...(options.publicKeyPath !== undefined
      ? { publicKeyPath: options.publicKeyPath }
      : {}),
    ...(options.localNodeBin !== undefined
      ? { localNodeBin: options.localNodeBin }
      : {}),
    ...(options.cacheDir !== undefined ? { cacheDir: options.cacheDir } : {}),
    ...(options.stageApp !== undefined ? { stageApp: options.stageApp } : {}),
    env,
    ...(options.promptPassphrase !== undefined
      ? { promptPassphrase: options.promptPassphrase }
      : {}),
  };
}

async function downloadVerifySignAndUpload(params: {
  readonly options: RunSignGitHubTagOptions;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly repo: string;
  readonly version: string;
  readonly commitSha: string;
  readonly highestSeq: number;
}): Promise<RunSignResult> {
  const { options, env, repo, version, commitSha, highestSeq } = params;
  const workDir = await mkdtemp(join(tmpdir(), "orca-release-sign-"));
  try {
    await (options.downloadAssets ?? defaultDownloadAssets)(
      options.tag,
      repo,
      workDir,
    );
    await verifyDownloadedAttestations({
      workDir,
      version,
      repo,
      verifyAttestation: options.verifyAttestation ?? defaultVerifyAttestation,
    });
    const signed = await runReleaseSignDirectory(
      buildSignDirectoryOptions(options, workDir, highestSeq, env),
    );
    if (
      signed.manifest.tag !== options.tag ||
      signed.manifest.commitSha !== commitSha
    ) {
      throw new Error(
        `草稿清单中的标签/提交号与本地主干标签 ${options.tag}（${commitSha}）不一致，已拒绝上传。`,
      );
    }
    const uploadSignature = options.uploadSignature ?? defaultUploadSignature;
    await uploadSignature(options.tag, repo, signed.signaturePath);
    await uploadSignature(options.tag, repo, signed.installScriptSignaturePath);
    if (options.publish !== false) {
      await (options.publishRelease ?? defaultPublishRelease)(options.tag, repo);
    }
    return signed;
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

export async function runReleaseSignGitHubTag(
  options: RunSignGitHubTagOptions,
): Promise<RunSignResult> {
  const env = options.env ?? process.env;
  const { version, commitSha } = await validateReleaseTagOnMain(
    options.repoRoot,
    options.tag,
    options.mainRef,
  );
  const pinnedPub = await readAndValidatePinnedPublicKey(
    options.repoRoot,
    options.publicKeyPath,
  );
  const repo = options.repo ?? RELEASE_REPOSITORY;
  const token = await resolveGitHubToken(options.tokenOverride);
  const releases = await listAllGitHubReleases({
    repo,
    token,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
  });
  assertTargetDraftReleaseReady({ releases, tag: options.tag, version });
  const highestSeq = await findHighestPublishedReleaseSeq({
    repo,
    token,
    pinnedPublicKey: pinnedPub,
    releases,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
  });
  return downloadVerifySignAndUpload({
    options,
    env,
    repo,
    version,
    commitSha,
    highestSeq,
  });
}
