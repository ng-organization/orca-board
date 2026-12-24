// 起角色时没删掉的角色目录（#1505）：登记进花名册的 `pendingCleanupDirs`，留给按单收、解散时再清。
// 里面有还能用的凭证；产出目录不另记，清角色目录时一起清。
import {
  WorkGroupRosterDocSchema, workGroupRosterDocName,
  type AgentId, type MachineCode, type WorkGroupDocGroupId, type WorkGroupPendingCleanupDirRecord,
} from "@orca-board/contract";
import { failureCode, failureReason } from "../../../adapters/failure-code.ts";
import type { HerdrDispatchPort } from "../../../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../../../adapters/herdr-types.ts";
import type { ServerLogger } from "../../../adapters/logger.ts";
import { casUpdateDoc } from "../../work-group-doc-cas.ts";
import { stopMemberTerminal } from "../../work-group-roster-ops.ts";

/** 记一个没删掉的角色目录。记不上只留一条日志：起角色照样往下走。 */
export type RecordLeftoverDir = (dirPath: string, agentId?: AgentId) => Promise<void>;

export function leftoverDirRecorder(params: {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly logger: Pick<ServerLogger, "warn">;
  readonly groupId: WorkGroupDocGroupId;
  readonly machineCode: MachineCode;
  readonly issueNumber: number | null | undefined;
}): RecordLeftoverDir {
  const { machineCode, issueNumber, groupId } = params;
  return async (dirPath, agentId) => {
    const record: WorkGroupPendingCleanupDirRecord = {
      machineCode, dirPath,
      ...(agentId !== undefined ? { agentId } : {}),
      ...(typeof issueNumber === "number" ? { issueNumber } : {}),
    };
    try {
      await casUpdateDoc({
        herdrClient: params.herdrClient, herdrDispatch: params.herdrDispatch,
        docName: workGroupRosterDocName(groupId), parseDoc: (raw) => WorkGroupRosterDocSchema.parse(raw),
        mutate: (current) => {
          const isKnown = current?.pendingCleanupDirs.some((item) => item.machineCode === machineCode && item.dirPath === dirPath);
          if (current === null || isKnown === true) return { nextDoc: current, shouldWrite: false, result: undefined };
          return { nextDoc: { ...current, pendingCleanupDirs: [...current.pendingCleanupDirs, record] }, shouldWrite: true, result: undefined };
        },
      });
    } catch (err: unknown) {
      params.logger.warn("work_group_leftover_role_dir_not_recorded", { machine: machineCode, reason: failureCode(err) });
    }
  };
}

/**
 * 收掉还没接到任务就退出的那一次：终端停掉，目录删掉，删不掉的记下来。
 * 终端停不掉就抛错，它占着的东西交给撤回去留。
 */
export async function dropExitedAttempt(params: {
  readonly herdrDispatch: HerdrDispatchPort;
  readonly logger: Pick<ServerLogger, "warn">;
  readonly address: string;
  readonly onStillRunning: () => void;
  readonly onStopped: () => void;
  readonly removeDir: () => Promise<void>;
  readonly recordDir: () => Promise<void>;
}): Promise<void> {
  try {
    await stopMemberTerminal(params.herdrDispatch, params.address);
  } catch (err: unknown) {
    params.onStillRunning();
    throw err;
  }
  params.onStopped();
  try {
    await params.removeDir();
  } catch (err: unknown) {
    params.logger.warn("work_group_spawn_command_sandbox_dir_left", { reason: failureReason(err) });
    await params.recordDir();
  }
}
