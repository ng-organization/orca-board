import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import type { GithubRepoTarget } from "./github-cli-rules.ts";

const ComparePagesSchema = z.array(
  z.object({ commits: z.array(z.object({ parents: z.array(z.unknown()) })) }),
);

export function buildCompareArgv(target: GithubRepoTarget, base: string, head: string): readonly string[] {
  const basePath = base.split("/").map(encodeURIComponent).join("/");
  return ["api", "--paginate", "--slurp", `repos/${target.owner}/${target.repo}/compare/${basePath}...${head}?per_page=100`];
}

/** `null` when the output is not the expected compare pages. */
export function parseCompareHasMergeCommit(stdout: string): boolean | null {
  try {
    const pages = parseJson(stdout, ComparePagesSchema);
    return pages.some((page) => page.commits.some((commit) => commit.parents.length > 1));
  } catch (err: unknown) {
    if (err instanceof SyntaxError || err instanceof z.ZodError) return null;
    throw err;
  }
}

export function mergeCommitRefusal(prNumber: number, base: string): string {
  return (
    `pull request #${String(prNumber)} has merge commits but merges by rebase, so it was not sent. ` +
    `Linearize the branch first: git fetch origin && git rebase origin/${base} && git push --force-with-lease --force-if-includes`
  );
}
