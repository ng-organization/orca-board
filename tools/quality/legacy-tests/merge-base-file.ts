import { formatUnknownError, runCommandBuffer } from "../check-shared.ts";

const COMMIT_ID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

/** 刚 git init、一个提交都没有的仓库；连这也查不出来就抛错。 */
async function hasNoCommits(cwd: string): Promise<boolean> {
  return (await runCommandBuffer("git", ["rev-list", "--all", "--max-count=1"], cwd)).length === 0;
}

async function readMergeBase(cwd: string): Promise<string | null> {
  let stdout: Buffer;
  try {
    stdout = await runCommandBuffer("git", ["merge-base", "HEAD", "origin/main"], cwd);
  } catch (err: unknown) {
    if (await hasNoCommits(cwd)) return null;
    throw new Error(`算不出 HEAD 跟 origin/main 的 merge-base（${formatUnknownError(err)}）`, { cause: err });
  }
  const commit = stdout.toString("utf8").trim();
  if (!COMMIT_ID_RE.test(commit)) throw new Error(`git merge-base HEAD origin/main 没有给出提交号（输出是 "${commit}"）`);
  return commit;
}

/**
 * 读 HEAD 跟 origin/main 分叉点上的文件：那个提交里没有这个文件、或仓库一个提交都没有给 null，算不出来就抛错。
 * 分叉点在一个读取器里只算一次。
 */
export function createMergeBaseFileReader(cwd: string): (filePath: string) => Promise<string | null> {
  let mergeBase: Promise<string | null> | undefined;
  return async (filePath) => {
    mergeBase ??= readMergeBase(cwd);
    const commit = await mergeBase;
    if (commit === null) return null;
    try {
      return (await runCommandBuffer("git", ["cat-file", "blob", `${commit}:${filePath}`], cwd)).toString("utf8");
    } catch (err: unknown) {
      const entry = await runCommandBuffer("git", ["ls-tree", "--full-tree", "-z", commit, "--", filePath], cwd);
      if (entry.length === 0) return null;
      throw err;
    }
  };
}
