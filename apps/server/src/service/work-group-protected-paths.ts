import { posix } from "node:path";
import type { WorkGroupRosterDoc } from "@orca-board/contract";
import { execSafe, isPathInside, normalizePath, type GcRulesDeps, type ListedWorktree } from "./work-group-gc-rules.ts";
import { formatExecFailure, hasUnsafeText } from "./work-group-worktree-helpers.ts";

/** 同一个位置的几种写法：登记的原样，以及解开符号链接后的真实路径。 */
type PathForms = readonly string[];

interface ProtectedScratchDir {
  readonly forms: PathForms;
  /** 所属的单还在办、在排队，或没写单号。 */
  readonly inUse: boolean;
}

/** 一台机器上全部组文档登记过的位置：删目录前拿它比对。 */
export interface ProtectedPaths {
  readonly worktrees: readonly PathForms[];
  readonly scratchDirs: readonly ProtectedScratchDir[];
  readonly repos: readonly PathForms[];
  /** 受管根目录（登记的工作目录的上一级）的真实路径。 */
  readonly managedRoots: ReadonlySet<string>;
  readonly branches: readonly { readonly branch: string; readonly repoPath: string | undefined }[];
}

type ProtectedPathsResult = { readonly ok: true; readonly paths: ProtectedPaths } | { readonly ok: false; readonly detail: string };
type RealPathReader = (path: string) => Promise<string | null>;

/** 没写单号的一律当在用。 */
export const isIssueInUse = (roster: WorkGroupRosterDoc, issueNumber: number | undefined): boolean =>
  issueNumber === undefined || roster.issueNumber === issueNumber || roster.issueQueue.includes(issueNumber);

/** 解开符号链接；路径不存在返回 null，查不出来（超时、发不出去、不是绝对路径）就抛错。 */
function createRealPathReader(deps: GcRulesDeps, machine: string): RealPathReader {
  const cache = new Map<string, string | null>();
  return async (path) => {
    const known = cache.get(path);
    if (known !== undefined) return known;
    if (hasUnsafeText(path) || !path.startsWith("/")) throw new Error(`cannot resolve registered path "${path}"`);
    const exec = await execSafe(deps, machine, ["realpath", path]);
    if (!exec.ok) throw new Error(exec.detail);
    if (exec.res.timed_out || exec.res.code === null) throw new Error(formatExecFailure("realpath", machine, exec.res));
    const real = exec.res.code === 0 ? normalizePath(exec.res.stdout.toString("utf8")) : null;
    if (real !== null && !real.startsWith("/")) throw new Error(`realpath returned no absolute path for "${path}"`);
    cache.set(path, real);
    return real;
  };
}

async function readForms(readReal: RealPathReader, raw: string): Promise<PathForms> {
  const path = normalizePath(raw);
  const real = await readReal(path);
  if (real !== null) return [path, real];
  // 目录本身已经没了：上一级还在的话，按上一级的真实路径拼出来。
  const parent = await readReal(posix.dirname(path));
  return parent === null ? [path] : [path, posix.join(parent, posix.basename(path))];
}

async function collectProtectedPaths(readReal: RealPathReader, machineCode: string, rosters: readonly WorkGroupRosterDoc[]): Promise<ProtectedPaths> {
  const worktrees: PathForms[] = [];
  const scratchDirs: ProtectedScratchDir[] = [];
  const repos: PathForms[] = [];
  const managedRoots = new Set<string>();
  const worktreeRecords = rosters.flatMap((roster) => roster.worktrees).filter((record) => record.machineCode === machineCode);
  const scratchRecords = rosters.flatMap((roster) => roster.scratchDirs.map((record) => ({ record, inUse: isIssueInUse(roster, record.issueNumber) })))
    .filter(({ record }) => record.machineCode === machineCode);
  for (const { repoPath } of [...worktreeRecords, ...scratchRecords.map(({ record }) => record)]) {
    if (repoPath !== undefined) repos.push(await readForms(readReal, repoPath));
  }
  for (const { worktreePath } of worktreeRecords) {
    if (worktreePath === undefined) continue;
    worktrees.push(await readForms(readReal, worktreePath));
    const root = await readReal(posix.dirname(normalizePath(worktreePath)));
    if (root !== null && root !== "/") managedRoots.add(root);
  }
  for (const { record, inUse } of scratchRecords) scratchDirs.push({ forms: await readForms(readReal, record.path), inUse });
  const branches = worktreeRecords.map(({ branch, repoPath }) => ({ branch, repoPath }));
  return { worktrees, scratchDirs, repos, managedRoots, branches };
}

/** 有一条登记的位置查不出来，就整台机器都不判：它可能正好是要删的那个。 */
export async function loadProtectedPaths(
  deps: GcRulesDeps, input: { readonly machine: string; readonly machineCode: string; readonly rosters: readonly WorkGroupRosterDoc[] },
): Promise<ProtectedPathsResult> {
  try {
    return { ok: true, paths: await collectProtectedPaths(createRealPathReader(deps, input.machine), input.machineCode, input.rosters) };
  } catch (err: unknown) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

/** `inner` 的任一写法在 `outer` 的任一写法里面，或就是它。 */
export const formsInside = (inner: PathForms, outer: PathForms): boolean => inner.some((path) => outer.some((root) => isPathInside(path, root)));
const formsOverlap = (left: PathForms, right: PathForms): boolean => formsInside(left, right) || formsInside(right, left);

export async function readPathForms(deps: GcRulesDeps, machine: string, path: string): Promise<{ readonly ok: true; readonly forms: PathForms } | { readonly ok: false; readonly detail: string }> {
  try {
    return { ok: true, forms: await readForms(createRealPathReader(deps, machine), path) };
  } catch (err: unknown) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * registered：已登记，或跟登记的位置有重叠；managed：没登记、直接放在受管根目录下；outside：没登记、在别处。
 * 「受管根目录下」只认直接下一级：有人把工作目录登记在很靠上的目录时，不至于把整棵树都当成可以收的。
 */
export type WorktreePlace = "registered" | "managed" | "outside" | "unknown";

export async function locateWorktree(
  deps: GcRulesDeps,
  input: { readonly machine: string; readonly repoPath: string; readonly target: ListedWorktree; readonly listed: readonly ListedWorktree[]; readonly paths: ProtectedPaths },
): Promise<WorktreePlace> {
  const { target, listed, paths } = input;
  const resolved = await readPathForms(deps, input.machine, target.path);
  if (!resolved.ok) return "unknown";
  const { forms } = resolved;
  const main = listed[0];
  const isMain = main === undefined || main.path === target.path;
  const registered = isMain
    || paths.worktrees.some((other) => formsOverlap(forms, other))
    || paths.scratchDirs.some((other) => formsOverlap(forms, other.forms))
    || paths.repos.some((repo) => formsInside(repo, forms))
    || listed.some((other) => other.path !== target.path && formsInside([other.path], forms))
    || paths.branches.some((other) => other.branch === target.branch && (other.repoPath === undefined || normalizePath(other.repoPath) === normalizePath(input.repoPath)));
  if (registered) return "registered";
  return paths.managedRoots.has(posix.dirname(forms.at(-1) ?? "/")) ? "managed" : "outside";
}
