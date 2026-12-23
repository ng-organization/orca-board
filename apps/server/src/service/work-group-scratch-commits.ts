import { posix } from "node:path";
import { readRealPath, readStdout, type CheckFailure, type GcRulesDeps } from "./work-group-gc-exec.ts";
import { checkPathExists, findStrayCommits, listCommits } from "./work-group-tree-checks.ts";

/** 哪个 git 目录没过；`commits` 是没推的那几条线各自最前面的提交，没查成时为空。 */
interface ScratchFinding { readonly gitDir: string; readonly commits: readonly string[]; readonly detail?: string; }
export interface ScratchCommitRefusal {
  readonly ok: false;
  /** 有一处确定没推就算 `unpushed`；`unknown` 是没查成。 */
  readonly kind: "unpushed" | "unknown";
  readonly findings: readonly ScratchFinding[];
}

const LINKED_WORKTREE_GIT_DIR = /\/worktrees\/[^/]+$/u;
/** 独立克隆删了就全没了，所以看它的全部引用；标签多半是拉下来的，储藏算没提交的草稿，都不看。 */
const ALL_LOCAL_REFS = ["--exclude=refs/tags/*", "--exclude=refs/stash", "--all"] as const;

const unknown = (gitDir: string, detail: string): ScratchCommitRefusal => ({ ok: false, kind: "unknown", findings: [{ gitDir, commits: [], detail }] });

/** 登记在别处仓库里的工作目录，删了只丢它自己的 `HEAD`，分支还在那个仓库里。 */
async function readRevisions(deps: GcRulesDeps, machine: string, dir: string): Promise<{ readonly ok: true; readonly from: readonly string[] } | CheckFailure> {
  const probe = await readStdout(deps, machine, "git rev-parse", ["git", "-C", dir, "rev-parse", "--show-prefix", "--git-dir"]);
  if (!probe.ok) return probe;
  const [prefix, gitDir = ""] = probe.stdout.split(/\r?\n/u);
  // `.git` 坏了时 git 会往上找，拿外层仓库来答；这时前缀不是空的。
  if (prefix !== "" || gitDir.length === 0) return { ok: false, detail: `"${dir}" is not the top of a readable git repository` };
  return { ok: true, from: LINKED_WORKTREE_GIT_DIR.test(gitDir) ? ["HEAD"] : ALL_LOCAL_REFS };
}

async function inspectGitDir(deps: GcRulesDeps, machine: string, dir: string): Promise<ScratchCommitRefusal | null> {
  const revisions = await readRevisions(deps, machine, dir);
  if (!revisions.ok) return unknown(dir, revisions.detail);
  const stray = await findStrayCommits(deps, { machine, dir, from: revisions.from, savedIn: ["--remotes"] });
  if (!stray.ok) return unknown(dir, stray.detail);
  return stray.tips.length > 0 ? { ok: false, kind: "unpushed", findings: [{ gitDir: dir, commits: stray.tips }] } : null;
}

/**
 * 验收临时目录里的每个 git 目录（登记过的工作目录、独立克隆），有没有没推、内容又不在主干里的提交。
 * 没提交的改动不管：那是跑测试留下的草稿。`node_modules` 里面的不看。
 */
export async function checkScratchCommits(deps: GcRulesDeps, machine: string, scratchDir: string): Promise<{ readonly ok: true } | ScratchCommitRefusal> {
  const found = await checkPathExists(deps, machine, scratchDir);
  if (!found.ok) return unknown(scratchDir, found.detail);
  if (!found.exists) return { ok: true };
  // find 不跟着最后一级的符号链接走；后面摘登记删的是真实路径里的，查的也得是它。
  const resolved = await readRealPath(deps, machine, scratchDir);
  if (!resolved.ok || resolved.real === null) return unknown(scratchDir, resolved.ok ? "could not resolve the real path" : resolved.detail);
  const listed = await readStdout(deps, machine, "find", ["find", resolved.real, "-name", "node_modules", "-prune", "-o", "-name", ".git", "-print"]);
  if (!listed.ok) return unknown(scratchDir, listed.detail);
  const refusals: ScratchCommitRefusal[] = [];
  for (const entry of listed.stdout.split(/\r?\n/u).filter((line) => line.length > 0)) {
    const refusal = await inspectGitDir(deps, machine, posix.dirname(entry));
    if (refusal !== null) refusals.push(refusal);
  }
  if (refusals.length === 0) return { ok: true };
  return { ok: false, kind: refusals.some((item) => item.kind === "unpushed") ? "unpushed" : "unknown", findings: refusals.flatMap((item) => item.findings) };
}

/** 给人看的一句：哪一样没过，在哪个 git 目录、哪几个提交。 */
export function describeScratchRefusal(refusal: ScratchCommitRefusal): string {
  const what = refusal.kind === "unpushed" ? "it holds commits that were never pushed" : "could not verify that it holds no unpushed commits";
  const where = refusal.findings.map(({ gitDir, commits, detail }) => `${gitDir}: ${detail ?? `never pushed ${listCommits(commits)}`}`);
  return `${what} (${where.join("; ")})`;
}
