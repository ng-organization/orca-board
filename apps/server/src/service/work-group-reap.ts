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
import { LIVE_VIEW_UNAVAILABLE, checkFreshLiveTerminalsInside, dropScratchWorktrees, reapMergedWorktree, type LiveView } from "./work-group-gc-rules.ts";
import { buildMachineLookupFromViews, buildStrictMachineLookupFromViews, resolveTerminalRef, sameTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";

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

/** 巡检清扫用：同一工作目录刚被判过「不能收」就先歇一阵，避免每轮都去问 gh。 */
export interface WorktreeReapGate {
  readonly isCoolingDown: (key: string) => boolean;
  readonly recordSkip: (key: string) => void;
}

/**
 * `issueNumber` 为数字时只收这一张单登记的资源；为 `null` 是巡检清扫：
 * 工作目录看全部单（靠合入证据挡未合入的），临时目录与会话只收「能证明成员已退出」的，验收临时目录不动。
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
async function readLiveView(deps: WorkGroupReapDeps): Promise<LiveView> {
  const listed = await deps.herdrClient.listTerminals(true);
  return {
    terminals: listed.terminals,
    machineCtx: buildStrictMachineLookupFromViews({ boardService: deps.boardService, store: deps.store, machines: listed.machines, nowIso: deps.nowIso }),
  };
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
    if (result.status === "reaped") {
      state.removed.worktrees.add(wtKey(wt));
      continue;
    }
    // 名单没取到就没判过，不进冷却，下一轮巡检再试。
    if (result.reason !== LIVE_VIEW_UNAVAILABLE) state.gate?.recordSkip(wtKey(wt));
    state.deps.logger.info("work_group_reap_worktree_skipped", {
      groupId: state.roster.groupId, issueNumber: state.issueNumber, branch: wt.branch, worktreePath: wt.worktreePath,
      reason: result.reason, ...(result.detail !== undefined ? { detail: result.detail } : {}),
    });
  }
}

async function dropAndRemoveScratch(state: ReapState, scratch: WorkGroupScratchDirRecord, machine: string): Promise<void> {
  const client = state.deps.herdrClient;
  const logCtx = { groupId: state.roster.groupId, issueNumber: state.issueNumber, path: scratch.path };
  if (!isSafeCleanupDirPath(scratch.path)) {
    state.deps.logger.warn("work_group_reap_scratch_unsafe_path", logCtx);
    return;
  }
  const liveCheck = { machineCode: scratch.machineCode, readLiveView: () => readLiveView(state.deps) };
  if (scratch.repoPath === undefined) {
    const live = await checkFreshLiveTerminalsInside({ client }, { machine, targetPath: scratch.path, ...liveCheck });
    if (live.state !== "clear") {
      state.deps.logger.info("work_group_reap_scratch_skipped", { ...logCtx, reason: live.state });
      return;
    }
  } else {
    const dropped = await dropScratchWorktrees({ client }, { machine, repoPath: scratch.repoPath, scratchDir: scratch.path, liveCheck });
    if (dropped.blockedBy !== undefined) {
      state.deps.logger.info("work_group_reap_scratch_skipped", { ...logCtx, reason: dropped.blockedBy.state });
      return;
    }
    if (!dropped.ok) {
      state.deps.logger.warn("work_group_reap_scratch_worktree_drop_failed", { ...logCtx, error: dropped.error });
      return;
    }
  }
  if ((await execRmRf(state.deps, machine, scratch.path)).ok) state.removed.scratchDirs.add(scratchKey(scratch));
}

async function reapIssueScratchDirs(state: ReapState): Promise<void> {
  if (state.issueNumber === null) return;
  for (const scratch of state.roster.scratchDirs) {
    if (scratch.issueNumber !== state.issueNumber) continue;
    const online = resolveOnlineMachine(scratch.machineCode, state.machineCtx);
    if (online !== null) await dropAndRemoveScratch(state, scratch, online.hcMachineName);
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
    exitedAgentIds: new Set(),
  };
  if (input.scope.worktrees) await reapIssueWorktrees(state);
  await reapIssueScratchDirs(state);
  await stopIsolatedSessions(state);
  await cleanPendingDirsAndMemberStages(state);
  await applyReapRemovals(deps, input.roster.groupId, state.removed);
}

export async function reapMergedIssueResources(deps: WorkGroupReapDeps, input: ReapMergedIssueInput): Promise<void> {
  const [rosterDoc, listed] = await Promise.all([
    readDocOrNull(deps.herdrClient, workGroupRosterDocName(input.groupId), (raw) => WorkGroupRosterDocSchema.parse(raw)),
    deps.herdrClient.listTerminals(true),
  ]);
  const roster = rosterDoc.value;
  if (roster === null) return;
  await reapRosterResources(deps, {
    roster, terminals: listed.terminals,
    machineCtx: buildMachineLookupFromViews({ boardService: deps.boardService, store: deps.store, machines: listed.machines, nowIso: deps.nowIso }),
    scope: { issueNumber: input.completedIssue ?? roster.issueNumber, worktrees: true },
  });
}
