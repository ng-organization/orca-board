// #1547：看各台机器的工作目录里真改过哪些文件（照决定第 122、130 条）。只看不动：除了取主干，什么都不改。
// 「改过」指磁盘上现在的内容：跟主干不一样，而且不是已经合进过主干的那部分。
import { failureCode } from "../adapters/failure-code.ts";
import { resolveOnlineMachine } from "./work-group-cleanup-exec.ts";
import {
  ScanFailure, fetchTrunk, gitOut, isAbsentOid, isContained, machineShell, mergeBase, readCandidates, readDisk, repoReader,
  type MachineShell, type PathVersions, type RawEntry, type RepoReader, type ScanFailureReason,
} from "./work-group-changed-files-git.ts";
import { withoutIgnored, type ChangedFile, type IgnoredChange } from "./work-group-changed-files-ignored.ts";
import { ownerOf, type OwnerContext, type RegisteredWorktree, type WorktreeOwner } from "./work-group-changed-files-owner.ts";
import { listWorktrees, withRealPathCache, type GcRulesDeps, type ListedWorktree } from "./work-group-gc-exec.ts";
import type { FreshLiveTerminalCheckInput, LiveView } from "./work-group-gc-rules.ts";

export { keepIgnoredAfterClaim, type ChangedFile, type IgnoredChange } from "./work-group-changed-files-ignored.ts";
export type { RegisteredWorktree, WorktreeOwner } from "./work-group-changed-files-owner.ts";

export interface ChangedFilesRepo { readonly machineCode: string; readonly repoPath: string }

export interface ScanChangedFilesInput {
  readonly repos: readonly ChangedFilesRepo[];
  readonly registered: readonly RegisteredWorktree[];
  readonly ignored: readonly IgnoredChange[];
  readonly readLiveView: FreshLiveTerminalCheckInput["readLiveView"];
}

export interface WorktreeChanges {
  readonly worktreePath: string; readonly owner: WorktreeOwner; readonly files: readonly ChangedFile[];
}

export type MachineChangedFiles =
  | { readonly machineCode: string; readonly state: "known"; readonly worktrees: readonly WorktreeChanges[] }
  | { readonly machineCode: string; readonly state: "unknown"; readonly reason: ScanFailureReason; readonly detail: string };

/** 一台机器上同时扫几个目录。 */
const WORKTREES_AT_ONCE = 8;

interface Version { readonly mode: string | null; readonly oid: string }

const fingerprintOf = ({ mode, oid }: Version): string => (mode === null || isAbsentOid(oid) ? "deleted" : `${mode}:${oid}`);
const ABSENT: Version = { mode: null, oid: "" };

/** 一个目录里比较用得上的东西。 */
interface Comparison {
  readonly reader: RepoReader;
  readonly worktreePath: string;
  readonly base: string;
  readonly tracked: ReadonlyMap<string, RawEntry>;
  readonly trunkChanges: ReadonlyMap<string, RawEntry>;
  /** 这个目录停着的提交比分叉点多出来的历史。 */
  readonly committed: PathVersions;
}

async function isChanged(comparison: Comparison, path: string, disk: Version): Promise<boolean> {
  const { reader, tracked, trunkChanges, committed } = comparison;
  const entry = tracked.get(path);
  const onTrunk = trunkChanges.get(path);
  const before = entry ?? onTrunk;
  const base: Version = before === undefined ? ABSENT : { mode: before.fromMode, oid: before.fromOid };
  const trunk: Version = onTrunk === undefined ? base : { mode: onTrunk.toMode, oid: onTrunk.toOid };
  const now = fingerprintOf(disk);
  if (now === fingerprintOf(trunk)) return false;
  // 主干没动过这个文件：目录里的跟分叉点不一样，就是它改的。
  if (onTrunk === undefined) return true;
  const landed = (await reader.history("--first-parent", comparison.base, reader.trunk)).get(path) ?? new Map<string, string>();
  const onceOnTrunk = (version: Version): boolean =>
    [...landed].some(([oid, mode]) => fingerprintOf({ mode, oid }) === fingerprintOf(version));
  if (now === fingerprintOf(base)) {
    // 通常是主干自己往前走了。例外：这个目录的改动合进去以后，又在目录里改回了原样。
    return [...(committed.get(path) ?? [])].some(([oid, mode]) => fingerprintOf({ mode, oid }) !== now && onceOnTrunk({ mode, oid }));
  }
  if (onceOnTrunk(disk)) return false;
  const versions = [...landed.keys()].filter((oid) => !isAbsentOid(oid));
  const mergeable = (disk.mode === "100644" || disk.mode === "100755") && !isAbsentOid(base.oid) && base.mode !== null && versions.length > 0;
  return !mergeable || !(await isContained(reader.shell, comparison.worktreePath, path, base.oid, versions));
}

async function changedFiles(reader: RepoReader, worktree: ListedWorktree, base: string): Promise<readonly ChangedFile[]> {
  const { shell, trunk } = reader;
  const [candidates, trunkChanges, committed] = await Promise.all([
    readCandidates(shell, worktree.path, base),
    base === trunk ? new Map<string, RawEntry>() : reader.trunkChanges(base),
    worktree.head === null || base === worktree.head || isAbsentOid(worktree.head) ? new Map<string, never>() : reader.history("--no-merges", base, worktree.head),
  ]);
  const tracked = new Map(candidates.tracked.map((entry) => [entry.path, entry]));
  // 提交过又改回原样的文件不在 diff-index 里，主干动过的话还得看一眼。
  const reverted = [...committed.keys()].filter((path) => trunkChanges.has(path));
  const paths = [...new Set([...tracked.keys(), ...candidates.untracked, ...reverted])].toSorted();
  if (paths.length === 0) return [];
  const comparison: Comparison = { reader, worktreePath: worktree.path, base, tracked, trunkChanges, committed };
  const disk = await readDisk(shell, worktree.path, paths);
  const files: ChangedFile[] = [];
  for (const path of paths) {
    const now = disk.get(path) ?? ABSENT;
    if (await isChanged(comparison, path, now)) files.push({ path, fingerprint: fingerprintOf(now) });
  }
  return files;
}

interface RepoScan {
  readonly reader: RepoReader;
  readonly owners: OwnerContext;
  readonly forkPoint: (head: string | null) => Promise<string>;
}

async function emptyTree(shell: MachineShell, repoPath: string): Promise<string> {
  return (await gitOut(shell, repoPath, ["hash-object", "-t", "tree", "/dev/null"])).trim();
}

/** 停着的提交跟主干的分叉点；还没有提交、或跟主干没有共同历史的，跟空目录比。同一个提交只问一次。 */
function forkPoints(reader: RepoReader): RepoScan["forkPoint"] {
  const known = new Map<string, Promise<string>>();
  const find = async (head: string | null): Promise<string> =>
    (head === null || isAbsentOid(head) ? null : await mergeBase(reader.shell, reader.repoPath, reader.trunk, head)) ?? emptyTree(reader.shell, reader.repoPath);
  return (head) => {
    const key = head ?? "";
    const found = known.get(key) ?? find(head);
    known.set(key, found);
    return found;
  };
}

async function scanWorktree(scan: RepoScan, ignored: readonly IgnoredChange[], worktree: ListedWorktree): Promise<WorktreeChanges | null> {
  const base = await scan.forkPoint(worktree.head);
  const all = await changedFiles(scan.reader, worktree, base);
  const files = withoutIgnored(all, ignored, { machineCode: scan.owners.machineCode, worktreePath: worktree.path });
  if (files.length === 0) return null;
  return { worktreePath: worktree.path, owner: await ownerOf(scan.owners, worktree, base === worktree.head), files };
}

/** 并着做，最多 `limit` 个；有一个失败就不再开新的。 */
async function mapLimited<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<readonly R[]> {
  const results: R[] = [];
  const queue = items.entries();
  let failed = false;
  const work = async (): Promise<void> => {
    for (const [at, item] of queue) {
      if (failed) return;
      try {
        results[at] = await task(item);
      } catch (err: unknown) {
        failed = true;
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, work));
  return results;
}

interface MachineScan {
  readonly shell: MachineShell;
  readonly machine: string;
  readonly machineCode: string;
  readonly view: LiveView;
  readonly input: ScanChangedFilesInput;
}

async function scanRepo(machineScan: MachineScan, repoPath: string): Promise<readonly WorktreeChanges[]> {
  const { shell, machine, machineCode, view, input } = machineScan;
  const [listed, trunk] = await Promise.all([listWorktrees(shell.deps, machine, repoPath), fetchTrunk(shell, repoPath)]);
  if (!listed.ok) throw shell.fail(`could not list the worktrees on machine "${machine}"`);
  const reader = repoReader(shell, repoPath, trunk);
  const registered = input.registered.filter((entry) => entry.machineCode === machineCode);
  const scan: RepoScan = { reader, owners: { shell, machine, machineCode, repoPath, registered, view }, forkPoint: forkPoints(reader) };
  // 目录已经没了的（prunable）和裸仓库那一条（没有 HEAD）没什么可扫。
  const present = listed.worktrees.filter((worktree) => !worktree.prunable && worktree.head !== null);
  const scanned = await mapLimited(present, WORKTREES_AT_ONCE, (worktree) => scanWorktree(scan, input.ignored, worktree));
  return scanned.flatMap((changes) => (changes === null ? [] : [changes]));
}

type LiveRead = { readonly ok: true; readonly view: LiveView } | { readonly ok: false; readonly detail: string };

async function scanMachine(deps: GcRulesDeps, input: ScanChangedFilesInput, live: LiveRead, machineCode: string): Promise<MachineChangedFiles> {
  const unknown = (reason: ScanFailureReason, detail: string): MachineChangedFiles => ({ machineCode, state: "unknown", reason, detail });
  if (!live.ok) return unknown("command_failed", live.detail);
  const { view } = live;
  const online = resolveOnlineMachine(machineCode, view.machineCtx);
  if (online === null) return unknown("offline", `machine "${machineCode}" is not connected`);
  const machine = online.hcMachineName;
  const machineScan: MachineScan = { shell: machineShell(withRealPathCache(deps), machine), machine, machineCode, view, input };
  try {
    const repos = input.repos.filter((repo) => repo.machineCode === machineCode);
    const worktrees = await Promise.all(repos.map(({ repoPath }) => scanRepo(machineScan, repoPath)));
    return { machineCode, state: "known", worktrees: worktrees.flat() };
  } catch (err: unknown) {
    return err instanceof ScanFailure ? unknown(err.reason, err.message) : unknown("command_failed", `scan failed: ${failureCode(err)}`);
  }
}

export async function scanChangedFiles(deps: GcRulesDeps, input: ScanChangedFilesInput): Promise<readonly MachineChangedFiles[]> {
  const live = await input.readLiveView().then(
    (view): LiveRead => ({ ok: true, view }),
    (err: unknown): LiveRead => ({ ok: false, detail: `could not read the terminal list: ${failureCode(err)}` }),
  );
  const machineCodes = [...new Set(input.repos.map((repo) => repo.machineCode))];
  return Promise.all(machineCodes.map((machineCode) => scanMachine(deps, input, live, machineCode)));
}
