import {
  WorkGroupInboxDocSchema,
  workGroupInboxDocName,
  type AgentId,
  type WorkGroupDocGroupId,
  type WorkGroupInboxDoc,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrFactEvent, HerdrSnapshotPayload } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { AuthService } from "./auth-service.ts";
import type { BoardService } from "./board-service.ts";
import {
  extractCompletedGroupIds,
  extractGeminiSlotHolders,
} from "./board-activity-state.ts";
import type { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import { readDocOrNull } from "./work-group-doc-cas.ts";
import { runGcSweep } from "./work-group-gc-sweep.ts";
import { readAllWorkGroupRosters, reconcilePersistedOrphanMembers } from "./work-group-orphan-cleanup.ts";
import { extractLabelsFromFactEvent, reconcileSingleTerminalReport } from "./work-group-report-labels.ts";
import { readSlotHolderSnapshot, reconcileSlotsInDoc } from "./work-group-slots.ts";
import {
  buildMachineLookupFromViews,
  buildStrictMachineLookupFromViews,
  loadFreshMachineLookup,
} from "./work-group-terminal-address.ts";

export interface WorkGroupReconcileDeps {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly boardService: BoardService;
  readonly store: StoragePort;
  readonly authService?: AuthService;
  readonly cleanupTracker: WorkGroupCleanupTracker;
  readonly activePendingSlotHolders: ReadonlySet<string>;
  readonly activeSpawningAgentIds: ReadonlySet<AgentId>;
  readonly logger: ServerLogger;
  readonly now: () => Date;
  readonly onReportAdvanced: (groupId: WorkGroupDocGroupId) => void;
  /** 只有标签时，占位进收件箱后等多久才叫醒负责人（毫秒）。 */
  readonly reportLabelWakeDelayMs?: number;
  /** 后台关闭时停掉还在等的叫醒。 */
  readonly closeSignal?: AbortSignal;
}

function labelWakeOptions(deps: WorkGroupReconcileDeps) {
  return {
    logger: deps.logger,
    ...(deps.reportLabelWakeDelayMs !== undefined ? { reportLabelWakeDelayMs: deps.reportLabelWakeDelayMs } : {}),
    ...(deps.closeSignal !== undefined ? { closeSignal: deps.closeSignal } : {}),
  };
}

async function readInboxesByGroupId(
  herdrClient: HerdrClientPort,
  rosters: readonly WorkGroupRosterDoc[],
  logger: ServerLogger,
): Promise<ReadonlyMap<string, WorkGroupInboxDoc | null>> {
  const entries = await Promise.all(
    rosters.map(async (roster) => {
      try {
        const doc = await readDocOrNull(
          herdrClient,
          workGroupInboxDocName(roster.groupId),
          (raw) => WorkGroupInboxDocSchema.parse(raw),
        );
        return [roster.groupId, doc.value] as const;
      } catch (err: unknown) {
        logger.warn("work_group_inbox_read_failed", {
          groupId: roster.groupId,
          error: err instanceof Error ? err.message : String(err),
        });
        return [roster.groupId, null] as const;
      }
    }),
  );
  return new Map(entries);
}

async function syncWorkGroupBoardContext(
  deps: Pick<WorkGroupReconcileDeps, "herdrClient" | "boardService" | "logger">,
  rosters: readonly WorkGroupRosterDoc[],
  slotsDoc: Awaited<ReturnType<typeof readSlotHolderSnapshot>>["doc"],
): Promise<void> {
  if (deps.boardService.updateWorkGroupContext === undefined) return;
  const inboxes = await readInboxesByGroupId(deps.herdrClient, rosters, deps.logger);
  deps.boardService.updateWorkGroupContext({
    rosters,
    geminiSlotHolders: extractGeminiSlotHolders(slotsDoc),
    completedGroupIds: extractCompletedGroupIds(rosters, inboxes),
  });
}

export function scheduleWorkGroupBoardContextRefresh(
  deps: Pick<WorkGroupReconcileDeps, "herdrClient" | "boardService" | "logger">,
): void {
  if (deps.boardService.updateWorkGroupContext === undefined) return;
  void Promise.all([
    readAllWorkGroupRosters(deps.herdrClient),
    readSlotHolderSnapshot(deps.herdrClient),
  ])
    .then(([rosters, slotSnapshot]) => syncWorkGroupBoardContext(deps, rosters, slotSnapshot.doc))
    .catch((err: unknown) => {
      deps.logger.warn("work_group_board_context_refresh_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
}

async function reconcileSlotsAndOrphans(params: {
  readonly deps: WorkGroupReconcileDeps;
  readonly nowIso: string;
  readonly eventTerminal?: string | null;
}) {
  const { deps, nowIso } = params;
  // Snapshot rosters, slot holders, and tracked cleanup entries BEFORE listTerminals(true)
  // so roles spawned/rebound while listing cannot be misclassified as exited.
  const eligibleTrackedEntries = deps.cleanupTracker.snapshotTrackedEntries();
  const [rosters, slotSnapshot] = await Promise.all([
    readAllWorkGroupRosters(deps.herdrClient),
    readSlotHolderSnapshot(deps.herdrClient),
  ]);
  const eligibleSlotHolders = slotSnapshot.holders;
  await syncWorkGroupBoardContext(deps, rosters, slotSnapshot.doc);
  const listed = await deps.herdrClient.listTerminals(true);
  const ctx = {
    herdrClient: deps.herdrClient,
    boardService: deps.boardService,
    store: deps.store,
    nowIso,
  };
  const strictCtx = buildStrictMachineLookupFromViews({ ...ctx, machines: listed.machines });
  await reconcileSlotsInDoc(
    { herdrClient: deps.herdrClient, herdrDispatch: deps.herdrDispatch },
    strictCtx,
    listed.terminals,
    deps.activePendingSlotHolders,
    eligibleSlotHolders,
  );
  if (params.eventTerminal !== undefined && params.eventTerminal !== null) {
    const machineCtx = buildMachineLookupFromViews({ ...ctx, machines: listed.machines });
    await deps.cleanupTracker.cleanupTerminalRef(params.eventTerminal, machineCtx);
  }
  await deps.cleanupTracker.reconcileLiveTerminals(
    listed.terminals,
    strictCtx,
    eligibleTrackedEntries,
  );
  await reconcilePersistedOrphanMembers({
    deps: {
      herdrClient: deps.herdrClient,
      herdrDispatch: deps.herdrDispatch,
      ...(deps.authService !== undefined ? { authService: deps.authService } : {}),
      logger: deps.logger,
    },
    rosters,
    terminals: listed.terminals,
    strictMachineCtx: strictCtx,
    protectedAgentIds: deps.activeSpawningAgentIds,
  });
  // 重启后内存里的清理登记已空：按组文档里持久化的清单，补收已退出成员的临时目录和隔离会话（不动工作目录，那归定时巡检）。
  await runGcSweep(
    {
      herdrClient: deps.herdrClient, herdrDispatch: deps.herdrDispatch, boardService: deps.boardService, store: deps.store,
      ...(deps.authService !== undefined ? { authService: deps.authService } : {}), logger: deps.logger, nowIso,
    },
    { rosters, terminals: listed.terminals, machineCtx: strictCtx, worktrees: false },
  );
  return { ctx, listed };
}

export async function reconcileWorkGroupSnapshot(
  deps: WorkGroupReconcileDeps,
  snapshot: HerdrSnapshotPayload,
): Promise<void> {
  try {
    const nowIso = deps.now().toISOString();
    const { ctx, listed } = await reconcileSlotsAndOrphans({ deps, nowIso });
    const machineCtx = buildMachineLookupFromViews({ ...ctx, machines: listed.machines });
    for (const terminal of snapshot.terminals) {
      try {
        await reconcileSingleTerminalReport({
          herdrClient: deps.herdrClient,
          herdrDispatch: deps.herdrDispatch,
          address: terminal.address,
          labels: terminal.labels,
          machineCtx,
          nowIso,
          onReportAdvanced: deps.onReportAdvanced,
          ...labelWakeOptions(deps),
        });
      } catch (err: unknown) {
        deps.logger.warn("work_group_snapshot_terminal_reconcile_failed", {
          terminal: terminal.address,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } catch (err: unknown) {
    deps.logger.warn("work_group_snapshot_reconcile_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function reconcileWorkGroupFactEvent(
  deps: WorkGroupReconcileDeps,
  event: HerdrFactEvent,
): Promise<void> {
  try {
    const nowIso = deps.now().toISOString();
    if (event.type === "finished" || event.type === "removed") {
      await reconcileSlotsAndOrphans({ deps, nowIso, eventTerminal: event.terminal });
      return;
    }
    if (event.terminal === null) return;
    const labels = extractLabelsFromFactEvent(event);
    if (labels === null) return;
    const ctx = {
      herdrClient: deps.herdrClient,
      boardService: deps.boardService,
      store: deps.store,
      nowIso,
    };
    const { wakeSettled } = await reconcileSingleTerminalReport({
      herdrClient: deps.herdrClient,
      herdrDispatch: deps.herdrDispatch,
      address: event.terminal,
      labels,
      machineCtx: await loadFreshMachineLookup(ctx),
      nowIso,
      onReportAdvanced: deps.onReportAdvanced,
      ...labelWakeOptions(deps),
    });
    await wakeSettled;
  } catch (err: unknown) {
    deps.logger.warn("work_group_event_reconcile_failed", {
      eventType: event.type,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
