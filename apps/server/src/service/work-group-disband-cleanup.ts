import type { WorkGroupRosterDoc, WorkGroupScratchDirRecord } from "@orca-board/contract";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { execRmRf, execStopIsolatedSession, isSafeCleanupDirPath, resolveOnlineMachine, type CleanupExecDeps } from "./work-group-cleanup-exec.ts";
import { dropScratchWorktrees } from "./work-group-gc-rules.ts";
import type { MachineLookupContext } from "./work-group-terminal-address.ts";

export interface DisbandCleanupDeps {
  readonly herdrClient: Pick<HerdrClientPort, "execOnMachine">;
  readonly logger: ServerLogger;
}

async function removeScratchDir(deps: CleanupExecDeps, scratch: WorkGroupScratchDirRecord, machine: string, groupId: string): Promise<void> {
  if (!isSafeCleanupDirPath(scratch.path)) {
    deps.logger.warn("work_group_disband_scratch_unsafe_path", { groupId, path: scratch.path });
    return;
  }
  if (scratch.repoPath !== undefined) {
    // 先让主仓库摘掉里面的 worktree 登记；摘不掉就不删目录，免得留下指向空目录的死登记。
    const dropped = await dropScratchWorktrees({ client: deps.herdrClient }, { machine, repoPath: scratch.repoPath, scratchDir: scratch.path });
    if (!dropped.ok) {
      deps.logger.warn("work_group_disband_scratch_worktree_drop_failed", { groupId, path: scratch.path, error: dropped.error });
      return;
    }
  }
  await execRmRf(deps, machine, scratch.path);
}

/**
 * 组解散时收掉组文档里还登记着的验收临时目录、待清理目录和隔离会话。
 * 成员终端此时已全部停掉；单项失败只记日志，不拦解散。
 */
export async function cleanupDisbandedRosterAssets(
  deps: DisbandCleanupDeps, roster: WorkGroupRosterDoc, machineCtx: MachineLookupContext,
): Promise<void> {
  for (const scratch of roster.scratchDirs) {
    const online = resolveOnlineMachine(scratch.machineCode, machineCtx);
    if (online !== null) await removeScratchDir(deps, scratch, online.hcMachineName, roster.groupId);
  }
  for (const item of roster.pendingCleanupDirs) {
    const online = resolveOnlineMachine(item.machineCode, machineCtx);
    if (online !== null) await execRmRf(deps, online.hcMachineName, item.dirPath);
  }
  for (const session of roster.isolatedSessions) {
    const online = resolveOnlineMachine(session.machineCode, machineCtx);
    if (online !== null) await execStopIsolatedSession(deps, online.hcMachineName, session.sessionName, { groupId: roster.groupId });
  }
}
