import { formatUnknownError, runCommandBuffer } from "../check-shared.ts";

const COMMIT_ID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

async function readMergeBase(cwd: string): Promise<string> {
  let stdout: Buffer;
  try {
    stdout = await runCommandBuffer("git", ["merge-base", "HEAD", "origin/main"], cwd);
  } catch (err: unknown) {
    throw new Error(`算不出 HEAD 跟 origin/main 的 merge-base（${formatUnknownError(err)}）`, { cause: err });
  }
  const commit = stdout.toString("utf8").trim();
  if (!COMMIT_ID_RE.test(commit)) throw new Error(`git merge-base HEAD origin/main 没有给出提交号（输出是 "${commit}"）`);
  return commit;
}

/** HEAD 跟 origin/main 分叉点上那份文件的内容；那个提交里没有这个文件给 null，算不出来就抛错。 */
export async function readMergeBaseFileText(cwd: string, filePath: string): Promise<string | null> {
  const commit = await readMergeBase(cwd);
  try {
    return (await runCommandBuffer("git", ["cat-file", "blob", `${commit}:${filePath}`], cwd)).toString("utf8");
  } catch (err: unknown) {
    const entry = await runCommandBuffer("git", ["ls-tree", "--full-tree", "-z", commit, "--", filePath], cwd);
    if (entry.length === 0) return null;
    throw err;
  }
}
