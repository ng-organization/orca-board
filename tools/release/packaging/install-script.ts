import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  THIRD_PARTY_NOTICES_REPO_PATH,
} from "../notices/third-party-notices.ts";
import { formatUnknownError } from "../../quality/check-shared.ts";
import { readGitFileAtCommit, readGitFileBytesAtCommit } from "./git-ops.ts";

export const INSTALL_SCRIPT_REPO_PATH = "tools/release/install/install.sh";
export const RELEASE_INSTALL_SCRIPT_FILENAME = "install.sh";
export const RELEASE_INSTALL_SCRIPT_SIGNATURE_FILENAME = "install.sh.sig";

export interface CommitReleaseInputs {
  readonly repoLicenseText: string;
  readonly thirdPartyNoticesText: string;
  readonly installScriptBytes: Buffer;
}

function unwrapSettled<T>(result: PromiseSettledResult<T>): T {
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

async function readRequiredCommitBytes(
  repoRoot: string,
  commitSha: string,
  repoRelPath: string,
): Promise<Buffer> {
  const content = await readGitFileBytesAtCommit(repoRoot, commitSha, repoRelPath);
  if (content === null) {
    throw new Error(`目标提交 ${commitSha} 缺少 ${repoRelPath} 文件。`);
  }
  return content;
}

export async function readCommitReleaseInputs(
  repoRoot: string,
  commitSha: string,
): Promise<CommitReleaseInputs> {
  const [licenseResult, noticesResult, installScriptResult] = await Promise.allSettled([
    readRequiredCommitText(repoRoot, commitSha, "LICENSE"),
    readRequiredCommitText(repoRoot, commitSha, THIRD_PARTY_NOTICES_REPO_PATH),
    readRequiredCommitBytes(repoRoot, commitSha, INSTALL_SCRIPT_REPO_PATH),
  ]);
  return {
    repoLicenseText: unwrapSettled(licenseResult),
    thirdPartyNoticesText: unwrapSettled(noticesResult),
    installScriptBytes: unwrapSettled(installScriptResult),
  };
}

export async function pathLstatOrNull(filePath: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(filePath);
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

export async function verifyInstallScriptAgainstCommit(
  repoRoot: string,
  artifactsDir: string,
  commitSha: string,
): Promise<Buffer> {
  const commitBytes = await readGitFileBytesAtCommit(
    repoRoot,
    commitSha,
    INSTALL_SCRIPT_REPO_PATH,
  );
  if (commitBytes === null) {
    throw new Error(
      `目标提交 ${commitSha} 缺少 ${INSTALL_SCRIPT_REPO_PATH}（${RELEASE_INSTALL_SCRIPT_FILENAME}），已拒绝盖章。`,
    );
  }
  const scriptPath = join(artifactsDir, RELEASE_INSTALL_SCRIPT_FILENAME);
  const statInfo = await pathLstatOrNull(scriptPath);
  if (statInfo === null) {
    throw new Error(
      `产物目录缺少 ${RELEASE_INSTALL_SCRIPT_FILENAME}，已拒绝盖章。`,
    );
  }
  if (statInfo.isSymbolicLink() || !statInfo.isFile()) {
    throw new Error(
      `产物目录中的 ${RELEASE_INSTALL_SCRIPT_FILENAME} 不是普通文件，已拒绝盖章。`,
    );
  }
  const actualBytes = await readFile(scriptPath);
  if (!actualBytes.equals(commitBytes)) {
    throw new Error(
      `产物目录中的 ${RELEASE_INSTALL_SCRIPT_FILENAME} 与目标提交 ${commitSha} 的 ${INSTALL_SCRIPT_REPO_PATH} 不一致，已拒绝盖章。`,
    );
  }
  return actualBytes;
}
