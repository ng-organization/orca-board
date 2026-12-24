import {
  WorkGroupRosterDocSchema, workGroupRosterDocName,
  type WorkGroupDocGroupId, type WorkGroupIsolatedSessionRecord, type WorkGroupMemberRecord,
  type WorkGroupPendingCleanupDirRecord, type WorkGroupScratchDirRecord, type WorkGroupWorktreeRecord,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { casUpdateDoc } from "./work-group-doc-cas.ts";

/** 回收这一轮收掉了哪些，最后从组文档里一起摘掉。 */
export interface RemovedKeys {
  readonly worktrees: Set<string>;
  readonly scratchDirs: Set<string>;
  readonly isolatedSessions: Set<string>;
  readonly pendingCleanupDirs: Set<string>;
  readonly clearedMemberIds: Set<string>;
}

export const wtKey = (w: WorkGroupWorktreeRecord): string => `${w.machineCode}\0${w.branch}\0${w.worktreePath ?? ""}`;
export const scratchKey = (s: WorkGroupScratchDirRecord): string => `${s.machineCode}\0${s.path}`;
export const sessionKey = (s: WorkGroupIsolatedSessionRecord): string => `${s.machineCode}\0${s.sessionName}`;
export const dirKey = (d: WorkGroupPendingCleanupDirRecord): string => `${d.machineCode}\0${d.dirPath}`;

function stripStagedDir(member: WorkGroupMemberRecord): WorkGroupMemberRecord {
  const copy: WorkGroupMemberRecord = { ...member };
  delete copy.stagedDir;
  return copy;
}

export async function applyReapRemovals(deps: { readonly herdrClient: HerdrClientPort; readonly herdrDispatch: HerdrDispatchPort }, groupId: WorkGroupDocGroupId, removed: RemovedKeys): Promise<void> {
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
