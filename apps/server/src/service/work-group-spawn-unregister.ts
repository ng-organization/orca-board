import {
  WorkGroupRosterDocSchema,
  workGroupRosterDocName,
  type MachineCode,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { casUpdateDoc } from "./work-group-doc-cas.ts";
import { sameTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";

interface UnregisterSpawnedMemberParams {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  /** The roster as read at the start of the spawn (under the group spawn lock). */
  readonly rosterBefore: WorkGroupRosterDoc;
  readonly machineCtx: MachineLookupContext;
  readonly machineCode: MachineCode;
  readonly terminalId: string;
  readonly stagedDirPath: string | undefined;
  readonly worktreePath: string | undefined;
  /** What the rollback really stopped or removed. */
  readonly gone: { readonly terminal: boolean; readonly stagedDir: boolean; readonly worktree: boolean };
}

/**
 * Takes a failed spawn's member out of the roster. Records that existed before the spawn stay, and so does the
 * record of whatever could not be stopped or removed: later sweeps and disband still need it to finish the job.
 */
export async function removeSpawnedMemberFromRoster(params: UnregisterSpawnedMemberParams): Promise<void> {
  const { rosterBefore, machineCode, gone } = params;
  const isTree = (item: WorkGroupRosterDoc["worktrees"][number]): boolean =>
    params.worktreePath !== undefined && item.machineCode === machineCode && item.worktreePath === params.worktreePath;
  const dropTree = gone.worktree && !rosterBefore.worktrees.some(isTree);
  const isMember = (item: WorkGroupRosterDoc["members"][number]): boolean =>
    sameTerminalRef(item.terminalId, params.terminalId, params.machineCtx);
  const previous = rosterBefore.members.filter(isMember);
  await casUpdateDoc({
    herdrClient: params.herdrClient,
    herdrDispatch: params.herdrDispatch,
    docName: workGroupRosterDocName(rosterBefore.groupId),
    parseDoc: (raw) => WorkGroupRosterDocSchema.parse(raw),
    mutate: (current) => {
      if (current === null) return { nextDoc: null, shouldWrite: false, result: undefined };
      const nextDoc: WorkGroupRosterDoc = {
        ...current,
        members: gone.terminal ? [...current.members.filter((item) => !isMember(item)), ...previous] : current.members,
        worktrees: dropTree ? current.worktrees.filter((item) => !isTree(item)) : current.worktrees,
        pendingCleanupDirs: gone.stagedDir
          ? current.pendingCleanupDirs.filter((item) => item.machineCode !== machineCode || item.dirPath !== params.stagedDirPath)
          : current.pendingCleanupDirs,
      };
      return { nextDoc, shouldWrite: true, result: undefined };
    },
  });
}
