import type { AgentId, WorkGroupDocGroupId } from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrFactEvent, HerdrSnapshotPayload } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { AuthService } from "./auth-service.ts";
import type { BoardService } from "./board-service.ts";
import { extractGeminiSlotHolders } from "./board-activity-state.ts";
import type { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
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
  deps.boardService.updateWorkGroupContext?.({
    rosters,
    geminiSlotHolders: extractGeminiSlotHolders(slotSnapshot.doc),
  });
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
    await reconcileSingleTerminalReport({
      herdrClient: deps.herdrClient,
      herdrDispatch: deps.herdrDispatch,
      address: event.terminal,
      labels,
      machineCtx: await loadFreshMachineLookup(ctx),
      nowIso,
      onReportAdvanced: deps.onReportAdvanced,
    });
  } catch (err: unknown) {
    deps.logger.warn("work_group_event_reconcile_failed", {
      eventType: event.type,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
