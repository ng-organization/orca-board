import { posix } from "node:path";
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
import { casUpdateDoc, readDocOrNull } from "./work-group-doc-cas.ts";
import { checkLiveTerminalsInside, dropScratchWorktrees, reapMergedWorktree } from "./work-group-gc-rules.ts";
import { buildMachineLookupFromViews, resolveTerminalRef, sameTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";
import { SHORT_GIT_TIMEOUT_SECONDS, buildExecParams, formatExecFailure } from "./work-group-worktree-helpers.ts";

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

interface ReapState {
  readonly deps: WorkGroupReapDeps;
  readonly roster: WorkGroupRosterDoc;
  readonly issueNumber: number;
  readonly terminals: readonly HerdrTerminal[];
  readonly machineCtx: MachineLookupContext;
  readonly removed: RemovedKeys;
  readonly exitedAgentIds: Set<string>;
}

const wtKey = (w: WorkGroupWorktreeRecord): string => `${w.machineCode}\0${w.branch}\0${w.worktreePath ?? ""}`;
const scratchKey = (s: WorkGroupScratchDirRecord): string => `${s.machineCode}\0${s.path}`;
const sessionKey = (s: WorkGroupIsolatedSessionRecord): string => `${s.machineCode}\0${s.sessionName}`;
const dirKey = (d: WorkGroupPendingCleanupDirRecord): string => `${d.machineCode}\0${d.dirPath}`;

function resolveOnlineMachine(machineCode: string, machineCtx: MachineLookupContext): { readonly hcMachineName: string } | null {
  if (machineCode === LOCAL_MACHINE_CODE) return { hcMachineName: LOCAL_MACHINE_CODE };
  const info = machineCtx.byCode.get(machineCode);
  return info !== undefined && info.state === "connected" ? { hcMachineName: info.hcMachineName } : null;
}

function isAgentLiveOrOffline(agentId: string, terminals: readonly HerdrTerminal[], machineCtx: MachineLookupContext): boolean {
  const resolved = resolveTerminalRef(agentId, machineCtx);
  if (resolved.isOffline) return true;
  return terminals.some(
    (t) => t.state === "live" && (sameTerminalRef(t.address, resolved.address, machineCtx) || sameTerminalRef(t.address, agentId, machineCtx)),
  );
}

const isValidSessionName = (sessionName: string): boolean => sessionName.length > 0 && !/[\s=\p{Cc}]/u.test(sessionName);

function isSafeCleanupDirPath(dirPath: string): boolean {
  if (!dirPath.startsWith("/") || /\p{Cc}/u.test(dirPath)) return false;
  if (dirPath.split("/").includes("..")) return false;
  const normalized = posix.normalize(dirPath).replace(/\/+$/u, "");
  return normalized.startsWith("/") && normalized.length > 1;
}

async function execRmRf(
  deps: WorkGroupReapDeps, machine: string, dirPath: string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly detail: string }> {
  if (!isSafeCleanupDirPath(dirPath)) {
    const detail = "refused unsafe cleanup directory path";
    deps.logger.warn("work_group_reap_rm_unsafe_path", { machine, dirPath, detail });
    return { ok: false, detail };
  }
  try {
    const res = await deps.herdrClient.execOnMachine(buildExecParams(machine, ["rm", "-rf", "--", dirPath], SHORT_GIT_TIMEOUT_SECONDS));
    if (res.timed_out || res.code !== 0) {
      const detail = formatExecFailure("rm -rf", machine, res);
      deps.logger.warn("work_group_reap_rm_failed", { machine, dirPath, detail });
      return { ok: false, detail };
    }
    return { ok: true };
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    deps.logger.warn("work_group_reap_rm_failed", { machine, dirPath, error: detail });
    return { ok: false, detail };
  }
}

async function reapIssueWorktrees(state: ReapState): Promise<void> {
  for (const wt of state.roster.worktrees) {
    if (wt.issueNumber !== state.issueNumber || wt.repoPath === undefined || wt.worktreePath === undefined) continue;
    const online = resolveOnlineMachine(wt.machineCode, state.machineCtx);
    if (online === null) continue;
    const result = await reapMergedWorktree(
      { client: state.deps.herdrClient },
      { machine: online.hcMachineName, machineCode: wt.machineCode, repoPath: wt.repoPath, worktreePath: wt.worktreePath, branch: wt.branch, terminals: state.terminals, machineCtx: state.machineCtx },
    );
    if (result.status === "reaped") {
      state.removed.worktrees.add(wtKey(wt));
      continue;
    }
    state.deps.logger.info("work_group_reap_worktree_skipped", {
      groupId: state.roster.groupId, issueNumber: state.issueNumber, branch: wt.branch, worktreePath: wt.worktreePath,
      reason: result.reason, ...(result.detail !== undefined ? { detail: result.detail } : {}),
    });
  }
}

async function reapIssueScratchDirs(state: ReapState): Promise<void> {
  for (const scratch of state.roster.scratchDirs) {
    if (scratch.issueNumber !== state.issueNumber) continue;
    const online = resolveOnlineMachine(scratch.machineCode, state.machineCtx);
    if (online === null) continue;
    const termCheck = await checkLiveTerminalsInside(
      { client: state.deps.herdrClient },
      { machine: online.hcMachineName, machineCode: scratch.machineCode, targetPath: scratch.path, terminals: state.terminals, machineCtx: state.machineCtx },
    );
    if (termCheck.state !== "clear") {
      state.deps.logger.info("work_group_reap_scratch_skipped", { groupId: state.roster.groupId, issueNumber: state.issueNumber, path: scratch.path, reason: termCheck.state });
      continue;
    }
    if (scratch.repoPath !== undefined) {
      const dropped = await dropScratchWorktrees({ client: state.deps.herdrClient }, { machine: online.hcMachineName, repoPath: scratch.repoPath, scratchDir: scratch.path });
      if (!dropped.ok) {
        state.deps.logger.warn("work_group_reap_scratch_worktree_drop_failed", { groupId: state.roster.groupId, issueNumber: state.issueNumber, path: scratch.path, error: dropped.error });
        continue;
      }
    }
    if ((await execRmRf(state.deps, online.hcMachineName, scratch.path)).ok) {
      state.removed.scratchDirs.add(scratchKey(scratch));
    }
  }
}

async function stopSingleSession(state: ReapState, session: WorkGroupIsolatedSessionRecord): Promise<void> {
  if (session.agentId !== undefined) {
    if (isAgentLiveOrOffline(session.agentId, state.terminals, state.machineCtx)) return;
    state.exitedAgentIds.add(session.agentId);
  }
  const online = resolveOnlineMachine(session.machineCode, state.machineCtx);
  if (online === null || !isValidSessionName(session.sessionName)) return;
  try {
    const argv = ["env", `HC_SESSION=${session.sessionName}`, "hc", "server", "stop"];
    const res = await state.deps.herdrClient.execOnMachine(buildExecParams(online.hcMachineName, argv, SHORT_GIT_TIMEOUT_SECONDS));
    if (!res.timed_out && res.code === 0) {
      state.removed.isolatedSessions.add(sessionKey(session));
      return;
    }
    state.deps.logger.warn("work_group_reap_isolated_session_failed", {
      groupId: state.roster.groupId, sessionName: session.sessionName, detail: formatExecFailure("hc server stop", online.hcMachineName, res),
    });
  } catch (err: unknown) {
    state.deps.logger.warn("work_group_reap_isolated_session_failed", {
      groupId: state.roster.groupId, sessionName: session.sessionName, error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function stopIsolatedSessions(state: ReapState): Promise<void> {
  for (const session of state.roster.isolatedSessions) {
    if (session.issueNumber === state.issueNumber) await stopSingleSession(state, session);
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
  if (member.stagedDir === undefined || !state.exitedAgentIds.has(id) || isAgentLiveOrOffline(id, state.terminals, state.machineCtx)) return;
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
    if (item.issueNumber === state.issueNumber) await cleanSinglePendingDir(state, item, cleanedPaths);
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

export async function reapMergedIssueResources(deps: WorkGroupReapDeps, input: ReapMergedIssueInput): Promise<void> {
  const [rosterDoc, listed] = await Promise.all([
    readDocOrNull(deps.herdrClient, workGroupRosterDocName(input.groupId), (raw) => WorkGroupRosterDocSchema.parse(raw)),
    deps.herdrClient.listTerminals(true),
  ]);
  const roster = rosterDoc.value;
  if (roster === null) return;
  const state: ReapState = {
    deps, roster, issueNumber: input.completedIssue ?? roster.issueNumber, terminals: listed.terminals,
    machineCtx: buildMachineLookupFromViews({ boardService: deps.boardService, store: deps.store, machines: listed.machines, nowIso: deps.nowIso }),
    removed: { worktrees: new Set(), scratchDirs: new Set(), isolatedSessions: new Set(), pendingCleanupDirs: new Set(), clearedMemberIds: new Set() },
    exitedAgentIds: new Set(),
  };
  await reapIssueWorktrees(state);
  await reapIssueScratchDirs(state);
  await stopIsolatedSessions(state);
  await cleanPendingDirsAndMemberStages(state);
  await applyReapRemovals(deps, input.groupId, state.removed);
}
