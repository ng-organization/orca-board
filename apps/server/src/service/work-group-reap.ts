import {
  AgentIdSchema, LOCAL_MACHINE_CODE, WorkGroupRosterDocSchema, workGroupRosterDocName,
  type WorkGroupDocGroupId, type WorkGroupIsolatedSessionRecord, type WorkGroupMemberRecord,
  type WorkGroupPendingCleanupDirRecord, type WorkGroupRosterDoc, type WorkGroupScratchDirRecord,
  type WorkGroupWorktreeRecord,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { AuthService } from "./auth-service.ts";
import type { BoardService } from "./board-service.ts";
import { execRmRf, execStopIsolatedSession, isSafeCleanupDirPath, resolveOnlineMachine } from "./work-group-cleanup-exec.ts";
import { casUpdateDoc, readDocOrNull } from "./work-group-doc-cas.ts";
import { withRealPathCache, type GcRulesDeps } from "./work-group-gc-exec.ts";
import { LIVE_VIEW_UNAVAILABLE, checkScratchBlocked, dropScratchWorktrees, reapMergedWorktree, refuseByRegisteredInside, type DropScratchWorktreesInput, type DropScratchWorktreesResult, type LiveView, type ReapMergedWorktreeResult } from "./work-group-gc-rules.ts";
import { isIssueInUse } from "./work-group-protected-paths.ts";
import { reportKeptDirectory } from "./work-group-reap-notice.ts";
import { describeScratchRefusal } from "./work-group-scratch-commits.ts";
import { isIssueCompleted, refuseByGithubIssue, refuseScratchRemoval } from "./work-group-scratch-rules.ts";
import { buildMachineLookupFromViews, buildStrictMachineLookupFromViews, resolveTerminalRef, sameTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";
import { describeTreeRefusal, type TreeRefusal } from "./work-group-tree-checks.ts";

export interface WorkGroupReapDeps {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly boardService: Pick<BoardService, "listMachineStates">;
  readonly store: Pick<StoragePort, "ensureMachineCode">;
  readonly authService?: AuthService;
  readonly logger: ServerLogger;
  readonly nowIso: string;
}

export interface ReapMergedIssueInput {
  readonly groupId: WorkGroupDocGroupId;
  readonly completedIssue?: number;
}

interface RemovedKeys {
  readonly worktrees: Set<string>;
  readonly scratchDirs: Set<string>;
  readonly isolatedSessions: Set<string>;
  readonly pendingCleanupDirs: Set<string>;
  readonly clearedMemberIds: Set<string>;
}

/** 巡检清扫用：刚被判过「不能收」的先歇一阵，避免每轮都去问 gh；顺带记孤儿工作目录是从什么时候起的。 */
export interface WorktreeReapGate {
  /** 冷却和孤儿计时共用的间隔（秒）；不大于 0 时不收孤儿工作目录。 */
  readonly gapSeconds: number;
  readonly isCoolingDown: (key: string) => boolean;
  readonly recordSkip: (key: string) => void;
  /** 这一轮又看到它是孤儿；从第一次看到起已满间隔就返回 true。 */
  readonly markOrphan: (key: string) => boolean;
  /** 这一轮没确认是孤儿的，计时作废。 */
  readonly keepOrphans: (keys: ReadonlySet<string>) => void;
}

/**
 * `issueNumber` 为数字时只收这一张单登记的资源；为 `null` 是巡检清扫：
 * 工作目录看全部单（靠合入证据挡未合入的），临时目录与会话只收「能证明成员已退出」的，
 * 验收临时目录只在 `worktrees` 为 true 时收「能证明单已完结」的。
 */
export interface ReapScope {
  readonly issueNumber: number | null;
  readonly worktrees: boolean;
  readonly gate?: WorktreeReapGate;
}

interface ReapState {
  readonly deps: WorkGroupReapDeps;
  readonly roster: WorkGroupRosterDoc;
  readonly issueNumber: number | null;
  readonly gate: WorktreeReapGate | undefined;
  readonly terminals: readonly HerdrTerminal[];
  readonly machineCtx: MachineLookupContext;
  readonly removed: RemovedKeys;
  /** 这一轮判定分支已合入的工作目录登记。 */
  readonly mergedWorktrees: Set<string>;
  readonly exitedAgentIds: Set<string>;
}

const wtKey = (w: WorkGroupWorktreeRecord): string => `${w.machineCode}\0${w.branch}\0${w.worktreePath ?? ""}`;
const scratchKey = (s: WorkGroupScratchDirRecord): string => `${s.machineCode}\0${s.path}`;
const sessionKey = (s: WorkGroupIsolatedSessionRecord): string => `${s.machineCode}\0${s.sessionName}`;
const dirKey = (d: WorkGroupPendingCleanupDirRecord): string => `${d.machineCode}\0${d.dirPath}`;

const worktreeInScope = (state: ReapState, issueNumber: number | undefined): boolean =>
  state.issueNumber === null || issueNumber === state.issueNumber;
/** 巡检清扫时，没登记成员编号的记录无从判断成员退没退出，一律不碰。 */
const memberItemInScope = (state: ReapState, item: { readonly issueNumber?: number | undefined; readonly agentId?: string | undefined }): boolean =>
  state.issueNumber === null ? item.agentId !== undefined : item.issueNumber === state.issueNumber;

function isAgentLiveOrOffline(agentId: string, terminals: readonly HerdrTerminal[], machineCtx: MachineLookupContext): boolean {
  const resolved = resolveTerminalRef(agentId, machineCtx);
  if (resolved.isOffline) return true;
  return terminals.some(
    (t) => t.state === "live" && (sameTerminalRef(t.address, resolved.address, machineCtx) || sameTerminalRef(t.address, agentId, machineCtx)),
  );
}

/** 排队轮到后用：现列终端，并用严格机器视图（不在这份名单里的机器一律当不在线）。 */
export async function readLiveView(deps: WorkGroupReapDeps): Promise<LiveView> {
  const listed = await deps.herdrClient.listTerminals(true);
  return {
    terminals: listed.terminals,
    machineCtx: buildStrictMachineLookupFromViews({ boardService: deps.boardService, store: deps.store, machines: listed.machines, nowIso: deps.nowIso }),
  };
}

/**
 * 没收的要不要告诉负责人。按单回收的都要；巡检每轮都看全部登记，正在干活的目录没合入是正常的，
 * 只有本来该收了的才说：登记的分支已合入，或者这张单已经报过做完。
 */
const shouldTellLead = (state: ReapState, wt: WorkGroupWorktreeRecord, refusal: TreeRefusal): boolean =>
  state.issueNumber !== null || refusal.mergeProven || isIssueCompleted(state.roster, wt.issueNumber);

async function reportWorktreeSkipped(state: ReapState, wt: WorkGroupWorktreeRecord, result: Extract<ReapMergedWorktreeResult, { readonly status: "skipped" }>): Promise<void> {
  const { worktreePath, reason, detail, refusal } = result;
  // 名单没取到就没判过，不进冷却，下一轮巡检再试。
  if (reason !== LIVE_VIEW_UNAVAILABLE) state.gate?.recordSkip(wtKey(wt));
  state.deps.logger.info("work_group_reap_worktree_skipped", {
    groupId: state.roster.groupId, issueNumber: state.issueNumber, branch: wt.branch, worktreePath, reason, ...(detail !== undefined ? { detail } : {}),
  });
  if (refusal === undefined || !shouldTellLead(state, wt, refusal)) return;
  const kept = { machineCode: wt.machineCode, path: worktreePath, branch: wt.branch, kind: refusal.kind, text: describeTreeRefusal(refusal, wt.branch) };
  await reportKeptDirectory(state.deps, state.roster.groupId, state.machineCtx, kept);
}

async function reapIssueWorktrees(state: ReapState): Promise<void> {
  for (const wt of state.roster.worktrees) {
    if (!worktreeInScope(state, wt.issueNumber) || wt.repoPath === undefined || wt.worktreePath === undefined) continue;
    if (state.gate?.isCoolingDown(wtKey(wt)) === true) continue;
    const online = resolveOnlineMachine(wt.machineCode, state.machineCtx);
    if (online === null) continue;
    const result = await reapMergedWorktree(
      { client: state.deps.herdrClient },
      { machine: online.hcMachineName, machineCode: wt.machineCode, repoPath: wt.repoPath, worktreePath: wt.worktreePath, branch: wt.branch, readLiveView: () => readLiveView(state.deps) },
    );
    if (result.mergeProven) state.mergedWorktrees.add(wtKey(wt));
    if (result.status === "reaped") {
      state.removed.worktrees.add(wtKey(wt));
      continue;
    }
    await reportWorktreeSkipped(state, wt, result);
  }
}

type ScratchGuard = Pick<DropScratchWorktreesInput, "machine" | "scratchDir" | "liveCheck" | "recheck">;

/** 先让主仓库摘掉目录里嵌套的工作目录登记；返回 false 表示没摘成，目录不能删。 */
async function dropNestedWorktrees(state: ReapState, git: GcRulesDeps, scratch: WorkGroupScratchDirRecord, guard: ScratchGuard, repoPath: string): Promise<boolean> {
  const dropped = await dropScratchWorktrees(git, { ...guard, repoPath });
  if (dropped.blockedBy !== undefined) await reportScratchBlocked(state, scratch, dropped.blockedBy);
  else if (!dropped.ok) {
    state.deps.logger.warn("work_group_reap_scratch_worktree_drop_failed", { groupId: state.roster.groupId, issueNumber: state.issueNumber, path: guard.scratchDir, error: dropped.error });
  }
  return dropped.ok;
}

async function reportScratchBlocked(state: ReapState, scratch: WorkGroupScratchDirRecord, blockedBy: NonNullable<DropScratchWorktreesResult["blockedBy"]>): Promise<void> {
  const fields = { groupId: state.roster.groupId, issueNumber: state.issueNumber, path: scratch.path };
  if (blockedBy.state !== "commits") {
    state.deps.logger.info("work_group_reap_scratch_skipped", { ...fields, reason: blockedBy.state, ...("detail" in blockedBy ? { detail: blockedBy.detail } : {}) });
    return;
  }
  const { kind } = blockedBy.refusal;
  const text = describeScratchRefusal(blockedBy.refusal);
  state.deps.logger.info("work_group_reap_scratch_skipped", { ...fields, reason: kind, detail: text });
  await reportKeptDirectory(state.deps, state.roster.groupId, state.machineCtx, { machineCode: scratch.machineCode, path: scratch.path, kind, text });
}

/** `recheck` 在每次动手前再问一遍登记；返回 false 表示这次没收掉。 */
async function dropAndRemoveScratch(
  state: ReapState, git: GcRulesDeps, scratch: WorkGroupScratchDirRecord, machine: string, recheck: () => Promise<string | null>,
): Promise<boolean> {
  if (!isSafeCleanupDirPath(scratch.path)) {
    state.deps.logger.warn("work_group_reap_scratch_unsafe_path", { groupId: state.roster.groupId, issueNumber: state.issueNumber, path: scratch.path });
    return false;
  }
  const guard: ScratchGuard = {
    machine, scratchDir: scratch.path, liveCheck: { machineCode: scratch.machineCode, readLiveView: () => readLiveView(state.deps) }, recheck,
  };
  // 没有嵌套登记要摘时，先查一遍把慢的真实路径解好，下面那一遍才快。
  if (scratch.repoPath === undefined) await checkScratchBlocked(git, guard);
  else if (!(await dropNestedWorktrees(state, git, scratch, guard, scratch.repoPath))) return false;
  const blockedBy = await checkScratchBlocked(git, guard);
  if (blockedBy !== null) {
    await reportScratchBlocked(state, scratch, blockedBy);
    return false;
  }
  if (!(await execRmRf(state.deps, machine, scratch.path)).ok) return false;
  state.removed.scratchDirs.add(scratchKey(scratch));
  return true;
}

async function sweepScratchDir(state: ReapState, scratch: WorkGroupScratchDirRecord, machine: string): Promise<void> {
  const { deps, roster, gate } = state;
  const git = withRealPathCache({ client: deps.herdrClient });
  const gateKey = `scratch\0${roster.groupId}\0${scratchKey(scratch)}\0${String(scratch.issueNumber)}`;
  const branches = roster.worktrees.filter((w) => w.issueNumber === scratch.issueNumber);
  const branchMerged = branches.length > 0 && branches.every((w) => state.mergedWorktrees.has(wtKey(w)));
  if (!branchMerged && !isIssueCompleted(roster, scratch.issueNumber)) {
    if (gate?.isCoolingDown(gateKey) === true) return;
    const refusal = await refuseByGithubIssue(git, machine, scratch);
    if (refusal !== null) {
      gate?.recordSkip(gateKey);
      deps.logger.info("work_group_reap_scratch_skipped", { groupId: roster.groupId, issueNumber: scratch.issueNumber ?? null, path: scratch.path, reason: refusal });
      return;
    }
  }
  const removed = await dropAndRemoveScratch(state, git, scratch, machine, () => refuseScratchRemoval(deps.herdrClient, git, { groupId: roster.groupId, machine, scratch }));
  if (!removed) gate?.recordSkip(gateKey);
}

const readRosterDoc = async (deps: WorkGroupReapDeps, groupId: WorkGroupDocGroupId): Promise<WorkGroupRosterDoc | null> =>
  (await readDocOrNull(deps.herdrClient, workGroupRosterDocName(groupId), (raw) => WorkGroupRosterDocSchema.parse(raw))).value;

async function reapIssueScratchDirs(state: ReapState, sweep: boolean): Promise<void> {
  for (const scratch of state.roster.scratchDirs) {
    if (state.issueNumber === null ? !sweep || isIssueInUse(state.roster, scratch.issueNumber) : scratch.issueNumber !== state.issueNumber) continue;
    const online = resolveOnlineMachine(scratch.machineCode, state.machineCtx);
    if (online === null) continue;
    if (state.issueNumber === null) await sweepScratchDir(state, scratch, online.hcMachineName);
    else {
      const git = withRealPathCache({ client: state.deps.herdrClient });
      const readRoster = async (): Promise<WorkGroupRosterDoc> => (await readRosterDoc(state.deps, state.roster.groupId)) ?? state.roster;
      await dropAndRemoveScratch(state, git, scratch, online.hcMachineName, () => refuseByRegisteredInside(git, { ...scratch, machine: online.hcMachineName, readRoster }));
    }
  }
}

async function stopSingleSession(state: ReapState, session: WorkGroupIsolatedSessionRecord): Promise<void> {
  if (session.agentId !== undefined) {
    if (isAgentLiveOrOffline(session.agentId, state.terminals, state.machineCtx)) return;
    state.exitedAgentIds.add(session.agentId);
  }
  const online = resolveOnlineMachine(session.machineCode, state.machineCtx);
  if (online === null) return;
  const stopped = await execStopIsolatedSession(state.deps, online.hcMachineName, session.sessionName, { groupId: state.roster.groupId });
  if (stopped.ok) state.removed.isolatedSessions.add(sessionKey(session));
}

async function stopIsolatedSessions(state: ReapState): Promise<void> {
  for (const session of state.roster.isolatedSessions) {
    if (memberItemInScope(state, session)) await stopSingleSession(state, session);
  }
}

function revokeAgentIfValid(authService: AuthService | undefined, agentId: string | undefined): void {
  if (authService === undefined || agentId === undefined) return;
  const parsed = AgentIdSchema.safeParse(agentId);
  if (parsed.success) authService.revokeCredentialsForAgent(parsed.data);
}

async function cleanSinglePendingDir(state: ReapState, item: WorkGroupPendingCleanupDirRecord, cleanedPaths: Set<string>): Promise<void> {
  if (item.agentId !== undefined) {
    if (isAgentLiveOrOffline(item.agentId, state.terminals, state.machineCtx)) return;
    state.exitedAgentIds.add(item.agentId);
  }
  const online = resolveOnlineMachine(item.machineCode, state.machineCtx);
  if (online === null) return;
  if ((await execRmRf(state.deps, online.hcMachineName, item.dirPath)).ok) {
    state.removed.pendingCleanupDirs.add(dirKey(item));
    cleanedPaths.add(`${item.machineCode}\0${item.dirPath}`);
    revokeAgentIfValid(state.deps.authService, item.agentId);
  }
}

async function cleanExitedMemberStage(state: ReapState, member: WorkGroupMemberRecord, cleanedPaths: ReadonlySet<string>): Promise<void> {
  const id = member.agentId ?? member.terminalId;
  if (member.stagedDir === undefined || (state.issueNumber !== null && !state.exitedAgentIds.has(id))) return;
  if (isAgentLiveOrOffline(id, state.terminals, state.machineCtx)) return;
  const colon = id.indexOf(":");
  const machineCode = colon > 0 ? id.slice(0, colon) : LOCAL_MACHINE_CODE;
  const online = resolveOnlineMachine(machineCode, state.machineCtx);
  if (online === null) return;
  const alreadyCleaned = cleanedPaths.has(`${machineCode}\0${member.stagedDir}`);
  if (alreadyCleaned || (await execRmRf(state.deps, online.hcMachineName, member.stagedDir)).ok) {
    state.removed.clearedMemberIds.add(id);
    revokeAgentIfValid(state.deps.authService, id);
  }
}

async function cleanPendingDirsAndMemberStages(state: ReapState): Promise<void> {
  const cleanedPaths = new Set<string>();
  for (const item of state.roster.pendingCleanupDirs) {
    if (memberItemInScope(state, item)) await cleanSinglePendingDir(state, item, cleanedPaths);
  }
  for (const member of state.roster.members) {
    await cleanExitedMemberStage(state, member, cleanedPaths);
  }
}

function stripStagedDir(member: WorkGroupMemberRecord): WorkGroupMemberRecord {
  const copy: WorkGroupMemberRecord = { ...member };
  delete copy.stagedDir;
  return copy;
}

async function applyReapRemovals(deps: WorkGroupReapDeps, groupId: WorkGroupDocGroupId, removed: RemovedKeys): Promise<void> {
  const nothingChanged =
    removed.worktrees.size === 0 && removed.scratchDirs.size === 0 &&
    removed.isolatedSessions.size === 0 && removed.pendingCleanupDirs.size === 0 &&
    removed.clearedMemberIds.size === 0;
  if (nothingChanged) return;
  await casUpdateDoc({
    herdrClient: deps.herdrClient, herdrDispatch: deps.herdrDispatch,
    docName: workGroupRosterDocName(groupId), parseDoc: (raw) => WorkGroupRosterDocSchema.parse(raw),
    mutate: (current) => {
      if (current === null) return { nextDoc: null, shouldWrite: false, result: undefined };
      const worktrees = current.worktrees.filter((w) => !removed.worktrees.has(wtKey(w)));
      const scratchDirs = current.scratchDirs.filter((s) => !removed.scratchDirs.has(scratchKey(s)));
      const isolatedSessions = current.isolatedSessions.filter((s) => !removed.isolatedSessions.has(sessionKey(s)));
      const pendingCleanupDirs = current.pendingCleanupDirs.filter((d) => !removed.pendingCleanupDirs.has(dirKey(d)));
      const members = current.members.map((m) =>
        m.stagedDir !== undefined && removed.clearedMemberIds.has(m.agentId ?? m.terminalId) ? stripStagedDir(m) : m,
      );
      return { nextDoc: { ...current, worktrees, scratchDirs, isolatedSessions, pendingCleanupDirs, members }, shouldWrite: true, result: undefined };
    },
  });
}

export async function reapRosterResources(
  deps: WorkGroupReapDeps,
  input: { readonly roster: WorkGroupRosterDoc; readonly terminals: readonly HerdrTerminal[]; readonly machineCtx: MachineLookupContext; readonly scope: ReapScope },
): Promise<void> {
  const state: ReapState = {
    deps, roster: input.roster, issueNumber: input.scope.issueNumber, gate: input.scope.gate, terminals: input.terminals,
    machineCtx: input.machineCtx,
    removed: { worktrees: new Set(), scratchDirs: new Set(), isolatedSessions: new Set(), pendingCleanupDirs: new Set(), clearedMemberIds: new Set() },
    mergedWorktrees: new Set(), exitedAgentIds: new Set(),
  };
  if (input.scope.worktrees) await reapIssueWorktrees(state);
  await reapIssueScratchDirs(state, input.scope.worktrees);
  await stopIsolatedSessions(state);
  await cleanPendingDirsAndMemberStages(state);
  await applyReapRemovals(deps, input.roster.groupId, state.removed);
}

export async function reapMergedIssueResources(deps: WorkGroupReapDeps, input: ReapMergedIssueInput): Promise<void> {
  const [roster, listed] = await Promise.all([readRosterDoc(deps, input.groupId), deps.herdrClient.listTerminals(true)]);
  if (roster === null) return;
  await reapRosterResources(deps, {
    roster, terminals: listed.terminals,
    machineCtx: buildMachineLookupFromViews({ boardService: deps.boardService, store: deps.store, machines: listed.machines, nowIso: deps.nowIso }),
    scope: { issueNumber: input.completedIssue ?? roster.issueNumber, worktrees: true },
  });
}
