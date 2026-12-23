// #1547：工作目录是哪张单的。登记过的认登记，没登记的认分支，没挂分支的认停在哪张单的提交上。
import { gitOut, type MachineShell } from "./work-group-changed-files-git.ts";
import { normalizePath, readRealPath, type ListedWorktree } from "./work-group-gc-exec.ts";
import { checkLiveTerminalsInside, type LiveView } from "./work-group-gc-rules.ts";

/** 花名册里登记的工作目录；没有路径的那种只用来认分支。 */
export interface RegisteredWorktree {
  readonly machineCode: string; readonly worktreePath?: string; readonly branch: string; readonly issueNumber: number;
}

export type WorktreeOwner =
  | { readonly kind: "issue"; readonly issueNumber: number; readonly by: "registered" | "branch" | "commit" }
  | { readonly kind: "unknown"; readonly liveTerminalId: string | null };

export interface OwnerContext {
  readonly shell: MachineShell;
  readonly machine: string;
  readonly machineCode: string;
  readonly repoPath: string;
  /** 这台机器上登记的。 */
  readonly registered: readonly RegisteredWorktree[];
  readonly view: LiveView;
}

const ISSUE_IN_BRANCH = /^[^/]+\/(\d+)-/u;

function branchIssue(context: OwnerContext, branch: string): number | null {
  const known = context.registered.find((entry) => entry.branch === branch);
  if (known !== undefined) return known.issueNumber;
  const digits = ISSUE_IN_BRANCH.exec(branch)?.[1];
  return digits === undefined ? null : Number(digits);
}

async function registeredAt(context: OwnerContext, worktreePath: string): Promise<RegisteredWorktree | undefined> {
  const target = normalizePath(worktreePath);
  const withPath = context.registered.flatMap((entry) => (entry.worktreePath === undefined ? [] : [{ entry, path: normalizePath(entry.worktreePath) }]));
  const direct = withPath.find(({ path }) => path === target);
  if (direct !== undefined) return direct.entry;
  // 登记的写法可能经过符号链接，git 列出来的是真实路径。
  for (const { entry, path } of withPath) {
    const resolved = await readRealPath(context.shell.deps, context.machine, path);
    if (!resolved.ok) throw context.shell.fail("could not resolve a registered worktree path");
    if (resolved.real === target) return entry;
  }
  return undefined;
}

/** 停着的提交在哪些分支里：离分支头最近的那张单；两张单一样近就认不出。 */
async function issueOfCommit(context: OwnerContext, head: string): Promise<number | null> {
  const refs = await gitOut(context.shell, context.repoPath, ["for-each-ref", "--contains", head, "--format=%(refname)", "refs/heads", "refs/remotes/origin"]);
  const candidates = refs.split("\n").flatMap((ref) => {
    const branch = ref.replace(/^refs\/(?:heads|remotes\/origin)\//u, "");
    const issueNumber = ref.length === 0 ? null : branchIssue(context, branch);
    return issueNumber === null ? [] : [{ ref, issueNumber }];
  });
  const measured = await Promise.all(candidates.map(async ({ ref, issueNumber }) => ({
    issueNumber, distance: Number((await gitOut(context.shell, context.repoPath, ["rev-list", "--count", `${head}..${ref}`])).trim()),
  })));
  const nearest = Math.min(...measured.map(({ distance }) => distance));
  const [first, ...rest] = new Set(measured.filter(({ distance }) => distance === nearest).map(({ issueNumber }) => issueNumber));
  return first !== undefined && rest.length === 0 ? first : null;
}

async function liveTerminal(context: OwnerContext, worktreePath: string): Promise<string | null> {
  const check = await checkLiveTerminalsInside(context.shell.deps, {
    machine: context.machine, machineCode: context.machineCode, targetPath: worktreePath, ...context.view,
  });
  if (check.state === "unknown") throw context.shell.fail(`could not check for live terminals on machine "${context.machine}"`);
  return check.state === "busy" ? check.terminalId : null;
}

/** `inTrunk`：停着的提交已经在主干里了，从它认不出单子。 */
export async function ownerOf(context: OwnerContext, worktree: ListedWorktree, inTrunk: boolean): Promise<WorktreeOwner> {
  const registered = await registeredAt(context, worktree.path);
  if (registered !== undefined) return { kind: "issue", issueNumber: registered.issueNumber, by: "registered" };
  if (worktree.branch !== null) {
    const issueNumber = branchIssue(context, worktree.branch);
    if (issueNumber !== null) return { kind: "issue", issueNumber, by: "branch" };
  } else if (worktree.head !== null && !inTrunk) {
    const issueNumber = await issueOfCommit(context, worktree.head);
    if (issueNumber !== null) return { kind: "issue", issueNumber, by: "commit" };
  }
  return { kind: "unknown", liveTerminalId: await liveTerminal(context, worktree.path) };
}
