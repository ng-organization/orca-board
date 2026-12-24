import {
  LOCAL_MACHINE_CODE, WORK_GROUP_CLEANUP_DETAIL_MAX,
  type DisbandWorkGroupOutput, type WorkGroupDisbandWorktreeItem, type WorkGroupDocGroupId, type WorkGroupRosterDoc, type WorkGroupWorktreeRecord,
} from "@orca-board/contract";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { resolveOnlineMachine } from "./work-group-cleanup-exec.ts";
import { pruneDesktopRegistry, resolveDesktopRegistryWorktrees, type DesktopRegistryPath, type DesktopRegistryWorktree } from "./work-group-desktop-registry.ts";
import { dropGroupBranch } from "./work-group-disband-branches.ts";
import { removeDisbandedWorktree } from "./work-group-disband-cleanup.ts";
import { findOwnLead } from "./work-group-disband-terminals.ts";
import type { MachineLookupContext } from "./work-group-terminal-address.ts";

/** 解散时收这个组自己建的东西：工作目录、本地分支、自己起的负责人。 */
interface DisbandOwnDeps {
  readonly herdrClient: HerdrClientPort;
  readonly logger: ServerLogger;
  readonly desktopRegistryPath?: DesktopRegistryPath;
}

type KeptBranch = NonNullable<DisbandWorkGroupOutput["keptBranches"]>[number];

/** 目录确实不在了的才去桌面工人注册表里剔；其余状态都是留下了，条目不许动。 */
const GONE_STATUSES: ReadonlySet<WorkGroupDisbandWorktreeItem["status"]> = new Set(["removed", "already_absent"]);

export async function cleanupRegisteredWorktrees(
  ctx: DisbandOwnDeps,
  groupId: WorkGroupDocGroupId,
  worktrees: readonly WorkGroupWorktreeRecord[],
  machineCtx: MachineLookupContext,
  force: boolean,
): Promise<WorkGroupDisbandWorktreeItem[]> {
  const registered = worktrees.flatMap(({ machineCode, repoPath, worktreePath, branch }) => {
    if (repoPath === undefined || worktreePath === undefined) return [];
    const machine = machineCode === LOCAL_MACHINE_CODE ? LOCAL_MACHINE_CODE : (machineCtx.byCode.get(machineCode)?.hcMachineName ?? machineCode);
    return [{ machineCode, machine, repoPath, worktreePath, branch }];
  });
  const registryDeps = { client: ctx.herdrClient, logger: ctx.logger, registryPath: ctx.desktopRegistryPath };
  const cleaned: (DesktopRegistryWorktree & WorkGroupDisbandWorktreeItem)[] = [];
  for (const wt of await resolveDesktopRegistryWorktrees(registryDeps, registered)) {
    const outcome = await removeDisbandedWorktree(ctx, { groupId, machine: wt.machine, repoPath: wt.repoPath, worktreePath: wt.worktreePath, branch: wt.branch, force });
    cleaned.push({ ...wt, ...outcome });
  }
  await pruneDesktopRegistry(registryDeps, cleaned.filter((wt) => GONE_STATUSES.has(wt.status)));
  return cleaned.map(({ machineCode, worktreePath, status, detail }) => ({ machineCode, worktreePath, status, ...(detail !== undefined ? { detail } : {}) }));
}

/** 收登记的本地分支；目录要先收掉。返回没删的和原因。 */
export async function dropRegisteredBranches(
  ctx: DisbandOwnDeps, worktrees: readonly WorkGroupWorktreeRecord[], machineCtx: MachineLookupContext,
): Promise<KeptBranch[]> {
  const kept: KeptBranch[] = [];
  for (const { machineCode, repoPath, worktreePath, branch } of worktrees) {
    if (repoPath === undefined || worktreePath === undefined) continue;
    const online = resolveOnlineMachine(machineCode, machineCtx);
    const outcome = online === null
      ? { status: "kept" as const, detail: "machine is not online" }
      : await dropGroupBranch({ client: ctx.herdrClient }, { machine: online.hcMachineName, repoPath, worktreePath, branch });
    if (outcome.status === "kept") kept.push({ machineCode, branch, detail: outcome.detail.slice(0, WORK_GROUP_CLEANUP_DETAIL_MAX) });
  }
  return kept;
}

/** 关这个组自己起的负责人；借来的不动。组文档这时已经删了，关不掉只记日志。 */
export async function stopOwnLead(
  ctx: DisbandOwnDeps, roster: Pick<WorkGroupRosterDoc, "groupId" | "leadTerminalId">, terminals: readonly HerdrTerminal[],
  machineCtx: MachineLookupContext, stop: (address: string) => Promise<void>,
): Promise<void> {
  const lead = findOwnLead(roster, terminals, machineCtx);
  if (lead === null) return;
  try {
    await stop(lead.address);
  } catch (err: unknown) {
    ctx.logger.warn("work_group_disband_lead_stop_failed", { groupId: roster.groupId, terminal: lead.address, error: err instanceof Error ? err.message : String(err) });
  }
}
