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
import { getEffectiveCwd } from "./board-reconciler.ts";
import { isPathInside } from "./work-group-gc-exec.ts";
import { findOwnLead, findTerminalHold } from "./work-group-disband-terminals.ts";
import { resolveTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";

/** 解散时收这个组自己建的东西：工作目录、本地分支、自己起的负责人。 */
interface DisbandOwnDeps {
  readonly herdrClient: HerdrClientPort;
  readonly logger: ServerLogger;
  readonly desktopRegistryPath?: DesktopRegistryPath;
}

type KeptBranch = NonNullable<DisbandWorkGroupOutput["keptBranches"]>[number];

/** 现查这个目录里有没有活终端；名单取不到会抛错，解散停在这里可以重来。 */
async function hasLiveTerminalInside(ctx: DisbandOwnDeps, tree: { readonly machineCode: string; readonly worktreePath: string }, machineCtx: MachineLookupContext): Promise<boolean> {
  const { terminals } = await ctx.herdrClient.listTerminals(true);
  return terminals.some((item) => item.state === "live" && resolveTerminalRef(item.address, machineCtx).terminalId.startsWith(`${tree.machineCode}:`)
    && [item.cwd, getEffectiveCwd(item)].some((cwd) => isPathInside(cwd, tree.worktreePath)));
}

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
    const occupied = (): Promise<boolean> => hasLiveTerminalInside(ctx, wt, machineCtx);
    const outcome = await removeDisbandedWorktree(ctx, { groupId, machine: wt.machine, repoPath: wt.repoPath, worktreePath: wt.worktreePath, branch: wt.branch, force, occupied });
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

/** 核别组和子终端要的现查结果；查不出来就抛错。 */
export interface LeadStopPorts {
  /** 成员停掉以后现列的终端。 */
  readonly listTerminals: () => Promise<readonly HerdrTerminal[]>;
  readonly readRosters: () => Promise<readonly Pick<WorkGroupRosterDoc, "groupId" | "leadTerminalId">[]>;
  readonly stop: (address: string) => Promise<void>;
}

/** 关这个组自己起的负责人；借来的、还带着别组或子终端的、核不了的都不动。组文档这时已经删了，只记日志。 */
export async function stopOwnLead(
  ctx: DisbandOwnDeps, roster: Pick<WorkGroupRosterDoc, "groupId" | "leadTerminalId">, machineCtx: MachineLookupContext, ports: LeadStopPorts,
): Promise<void> {
  const fields = { groupId: roster.groupId, terminal: roster.leadTerminalId };
  try {
    const terminals = await ports.listTerminals();
    const lead = findOwnLead(roster, terminals, machineCtx);
    if (lead === null) return;
    const hold = findTerminalHold({ groupId: roster.groupId, terminal: lead, rosters: await ports.readRosters(), terminals, machineCtx });
    if (hold === null) await ports.stop(lead.address);
    else ctx.logger.info("work_group_disband_lead_kept", { ...fields, reason: hold.kind, detail: hold.text });
  } catch (err: unknown) {
    ctx.logger.warn("work_group_disband_lead_stop_failed", { ...fields, error: err instanceof Error ? err.message : String(err) });
  }
}
