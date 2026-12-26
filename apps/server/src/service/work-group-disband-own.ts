import {
  LOCAL_MACHINE_CODE, WORK_GROUP_CLEANUP_DETAIL_MAX,
  type DisbandWorkGroupOutput, type WorkGroupDisbandWorktreeItem, type WorkGroupDocGroupId, type WorkGroupRosterDoc, type WorkGroupWorktreeRecord,
} from "@orca-board/contract";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { BoardService } from "./board-service.ts";
import { closeBaseUnlessLaunching } from "./work-group-base-terminal.ts";
import { resolveOnlineMachine } from "./work-group-cleanup-exec.ts";
import { pruneDesktopRegistry, resolveDesktopRegistryWorktrees, type DesktopRegistryPath, type DesktopRegistryWorktree } from "./work-group-desktop-registry.ts";
import { dropGroupBranch } from "./work-group-disband-branches.ts";
import { removeDisbandedWorktree } from "./work-group-disband-cleanup.ts";
import { checkFreshLiveTerminalsInside } from "./work-group-gc-rules.ts";
import { findOwnLead, findTerminalHold, findUnusedBase } from "./work-group-disband-terminals.ts";
import { buildStrictMachineLookupFromViews, resolveTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";

/** 解散时收这个组自己建的东西：工作目录、本地分支、自己起的负责人。 */
interface DisbandOwnDeps {
  readonly herdrClient: HerdrClientPort;
  readonly logger: ServerLogger;
  readonly desktopRegistryPath?: DesktopRegistryPath;
}

interface LiveViewDeps extends DisbandOwnDeps {
  readonly boardService: Pick<BoardService, "listMachineStates">;
  readonly store: Pick<StoragePort, "ensureMachineCode">;
  readonly nowIso: string;
}

type KeptBranch = NonNullable<DisbandWorkGroupOutput["keptBranches"]>[number];

/** 现查这个目录里有没有活终端（含符号链接真实路径）；名单取不到会抛错，解散停在这里可以重来。 */
async function hasLiveTerminalInside(
  ctx: LiveViewDeps,
  tree: { readonly machine: string; readonly machineCode: string; readonly worktreePath: string },
): Promise<boolean> {
  let listError: Error | undefined;
  const result = await checkFreshLiveTerminalsInside(
    { client: ctx.herdrClient },
    {
      machine: tree.machine,
      machineCode: tree.machineCode,
      targetPath: tree.worktreePath,
      readLiveView: async () => {
        try {
          const listed = await ctx.herdrClient.listTerminals(true);
          return {
            terminals: listed.terminals,
            machineCtx: buildStrictMachineLookupFromViews({
              boardService: ctx.boardService, store: ctx.store, machines: listed.machines, nowIso: ctx.nowIso,
            }),
          };
        } catch (err: unknown) {
          listError = err instanceof Error ? err : new Error(String(err));
          throw listError;
        }
      },
    },
  );
  if (listError !== undefined) throw listError;
  return result.state !== "clear";
}

/** 目录确实不在了的才去桌面工人注册表里剔；其余状态都是留下了，条目不许动。 */
const GONE_STATUSES: ReadonlySet<WorkGroupDisbandWorktreeItem["status"]> = new Set(["removed", "already_absent"]);

export async function cleanupRegisteredWorktrees(
  ctx: LiveViewDeps,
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
    const occupied = (): Promise<boolean> => hasLiveTerminalInside(ctx, wt);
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

type ClosingRoster = Pick<WorkGroupRosterDoc, "groupId" | "leadTerminalId">;

/** 组文档删掉以后收终端：先负责人，再看底座还有没有人用。 */
export async function stopLeadAndBase(ctx: DisbandOwnDeps, roster: ClosingRoster, machineCtx: MachineLookupContext, ports: LeadStopPorts): Promise<void> {
  await stopOwnLead(ctx, roster, machineCtx, ports);
  await stopUnusedBase(ctx, roster.groupId, machineCtx, ports);
}

/** 最后一个组解散才收底座；有组正在起、或别组和终端查不出来，都不关。 */
async function stopUnusedBase(ctx: DisbandOwnDeps, groupId: string, machineCtx: MachineLookupContext, ports: LeadStopPorts): Promise<void> {
  try {
    const checked = await closeBaseUnlessLaunching(ctx.herdrClient, async () => {
      const otherRosters = (await ports.readRosters()).filter((other) => other.groupId !== groupId);
      const base = findUnusedBase({ otherRosters, terminals: await ports.listTerminals(), machineCtx });
      if (base !== null) await ports.stop(base.address);
    });
    if (!checked) ctx.logger.info("work_group_disband_base_kept", { groupId, reason: "group_launching" });
  } catch (err: unknown) {
    ctx.logger.warn("work_group_disband_base_stop_failed", { groupId, error: err instanceof Error ? err.message : String(err) });
  }
}

/** 关负责人失败的组，记在内存里等巡检重试；不引入新的持久化格式。 */
const pendingLeadStopsByClient = new WeakMap<object, Map<string, ClosingRoster>>();

function pendingLeadStopsOf(owner: object): Map<string, ClosingRoster> {
  const existing = pendingLeadStopsByClient.get(owner);
  if (existing !== undefined) return existing;
  const created = new Map<string, ClosingRoster>();
  pendingLeadStopsByClient.set(owner, created);
  return created;
}

/** 巡检时重试此前解散没关掉的自起负责人，顺带再看一次底座；没有待重试的就不发任何请求。只有底座没关掉的不重试，留给下一个组解散时收。 */
export async function retryPendingLeadAndBaseStops(
  ctx: DisbandOwnDeps,
  machineCtx: MachineLookupContext,
  ports: LeadStopPorts,
): Promise<void> {
  const pending = pendingLeadStopsByClient.get(ctx.herdrClient);
  if (pending === undefined || pending.size === 0) return;
  for (const roster of [...pending.values()]) {
    await stopLeadAndBase(ctx, roster, machineCtx, ports);
  }
}

/** 关这个组自己起的负责人；借来的、还带着别组或子终端的、核不了的都不动。失败了记下来等巡检重试。 */
async function stopOwnLead(
  ctx: DisbandOwnDeps, roster: ClosingRoster, machineCtx: MachineLookupContext, ports: LeadStopPorts,
): Promise<void> {
  const fields = { groupId: roster.groupId, terminal: roster.leadTerminalId };
  const pending = pendingLeadStopsOf(ctx.herdrClient);
  try {
    const terminals = await ports.listTerminals();
    const lead = findOwnLead(roster, terminals, machineCtx);
    if (lead === null) {
      if (resolveTerminalRef(roster.leadTerminalId, machineCtx).isOffline) {
        pending.set(roster.groupId, roster);
        ctx.logger.warn("work_group_disband_lead_stop_deferred", { ...fields, reason: "machine_offline" });
        return;
      }
      pending.delete(roster.groupId);
      return;
    }
    const hold = findTerminalHold({ groupId: roster.groupId, terminal: lead, rosters: await ports.readRosters(), terminals, machineCtx });
    if (hold === null) await ports.stop(lead.address);
    else ctx.logger.info("work_group_disband_lead_kept", { ...fields, reason: hold.kind, detail: hold.text });
    pending.delete(roster.groupId);
  } catch (err: unknown) {
    pending.set(roster.groupId, roster);
    ctx.logger.warn("work_group_disband_lead_stop_failed", { ...fields, error: err instanceof Error ? err.message : String(err) });
  }
}
