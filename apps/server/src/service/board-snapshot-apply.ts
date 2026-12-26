import {
  LOCAL_MACHINE_CODE,
  TerminalIdSchema,
  type AgentId,
  type MachineCode,
  type TerminalId,
} from "@orca-board/contract";
import type { HerdrFactEvent, HerdrSnapshotPayload, HerdrTerminal } from "../adapters/herdr-types.ts";
import {
  emitBoardLifecycle,
  publishAgentOnBoard,
  removeAgentFromBoard,
  removeMachineFromBoard,
  type BoardRuntimeState,
} from "./board-agent-publishing.ts";
import { applyFactEventToTerminal, buildScopedIds, parseHerdrAddress } from "./board-helpers.ts";
import { withAgentMachineReachability } from "./board-machine-registry.ts";
import { parseProjectLabel } from "./board-project-labels.ts";
import { reconcileOtherProjectTerminals } from "./board-project-moves.ts";
import {
  collectConnectedMachines,
  pruneMissingAfterSnapshotForBoard,
} from "./board-snapshot-pruner.ts";
import {
  applyPreparedTerminalToBoard,
  prepareSnapshotTerminalsBounded,
  prepareTerminalForBoard,
  type PrepareTerminalResult,
  type PreparedTerminal,
} from "./board-terminal-reconcile.ts";
import {
  cancelDisconnectedMachineRetriesOnBoard,
  cancelProjectRetryIfUnusedOnBoard,
} from "./board-project-retry-sync.ts";
import { projectAgentTerminal } from "./board-terminal-screen.ts";
import { resolveAgentDisplayParts } from "./status-calculator.ts";

export function syncPublishedReachabilityOnBoard(
  state: BoardRuntimeState,
  skipMachineCodes?: ReadonlySet<MachineCode>,
): void {
  const resolveConnected = (code: MachineCode): boolean | undefined => {
    if (skipMachineCodes?.has(code) === true) return undefined;
    if (code === LOCAL_MACHINE_CODE) return true;
    const info = state.machines.getByCode(code);
    return info !== undefined ? info.state === "connected" : undefined;
  };
  for (const entry of [...state.publishedByAgentId.values()]) {
    const connected = resolveConnected(entry.summary.machineCode);
    if (connected === undefined) continue;
    const activity =
      state.activitiesByAgentId.get(entry.summary.id) ?? entry.summary.activity;
    const next = withAgentMachineReachability(entry.summary, connected, activity);
    if (next !== entry.summary) {
      publishAgentOnBoard(state, next, entry.project, activity);
    }
  }
  state.plainTerminals.syncMachineReachability(
    resolveConnected,
    state.eventBus,
    state.now().toISOString(),
  );
}

export function syncOtherProjectsOnBoard(
  state: BoardRuntimeState,
  excludeTerminalId?: TerminalId,
): void {
  reconcileOtherProjectTerminals({
    ...(excludeTerminalId !== undefined ? { excludeTerminalId } : {}),
    lineage: state.lineage,
    displayPartsOf: (agentId, project) => {
      const address = state.addressByAgentId.get(agentId);
      const terminal = address !== undefined ? state.terminalsByAddress.get(address) : undefined;
      return terminal !== undefined
        ? resolveAgentDisplayParts(
            state.lineage.withShownProjectName(terminal, project), state.options.homeDir, project.name,
          )
        : null;
    },
    publishedByAgentId: state.publishedByAgentId,
    activitiesByAgentId: state.activitiesByAgentId,
    plainTerminals: state.plainTerminals,
    projectsById: state.projectsById,
    store: state.options.store,
    eventBus: state.eventBus,
    nowIso: state.now().toISOString(),
    publishAgent: (summary, project, activity) => {
      publishAgentOnBoard(state, summary, project, activity);
    },
  });
}

function prepareTerminalOnBoard(
  state: BoardRuntimeState,
  terminal: HerdrTerminal,
): Promise<PrepareTerminalResult> {
  return prepareTerminalForBoard({
    terminal,
    getMachineInfo: (address) => state.machines.resolveForAddress(address),
    syncAndGetMachineInfo: state.syncAndGetMachineInfo,
    terminalsByAddress: state.terminalsByAddress,
    addressByAgentId: state.addressByAgentId,
    preRestartAgentIds: state.preRestartAgentIds,
    statusClearTracker: state.statusClearTracker,
    machines: state.machines,
    recognizeProvider: state.recognizeProvider,
    nowDate: state.now(),
    crashedAgentRetentionHours: state.options.crashedAgentRetentionHours,
    projectResolver: state.options.projectResolver,
    lineage: state.lineage,
    logger: state.options.logger,
    probeConversationActivity: (input) => state.conversationActivityProbe.probe(input),
    onFinishedRemove: (agentId, terminalId) => {
      removeAgentFromBoard(state, agentId, true, false);
      state.plainTerminals.remove(terminalId, state.eventBus, state.now().toISOString());
      emitBoardLifecycle(state, { kind: "terminal_finished", agentId });
    },
  });
}

function trackLineageOnBoard(state: BoardRuntimeState, prepared: PreparedTerminal): void {
  state.lineage.set(
    prepared.terminalId,
    prepared.ownProject,
    prepared.parentLabels.parentTerminalId,
    prepared.parentLabels.groupLabel,
    parseProjectLabel(prepared.terminal.labels),
    prepared.terminal.state === "live",
  );
}

function applyPreparedOnBoard(state: BoardRuntimeState, prepared: PreparedTerminal): void {
  applyPreparedTerminalToBoard({
    prepared,
    lineage: state.lineage,
    plainTerminals: state.plainTerminals,
    publishedByAgentId: state.publishedByAgentId,
    projectsById: state.projectsById,
    store: state.options.store,
    eventBus: state.eventBus,
    nowDate: state.now(),
    crashedAgentRetentionHours: state.options.crashedAgentRetentionHours,
    ...(state.options.homeDir !== undefined ? { homeDir: state.options.homeDir } : {}),
    projectAgent: (input) =>
      projectAgentTerminal({
        ...input,
        terminal: state.lineage.withShownProjectName(input.terminal, input.project),
        waitingForBackground: state.backgroundWaitTracker.evaluate(
          input.agentId,
          input.terminal,
          state.conversationActivityProbe.peekTurnStarter(input.agentId),
          state.conversationActivityProbe.peekReadSeq(),
        ),
        ...(state.options.extraKnownCommands !== undefined ? { extraKnownCommands: state.options.extraKnownCommands } : {}),
      }),
    removeAgent: (id, del) => {
      removeAgentFromBoard(state, id, del, false);
    },
    publishAgent: (summary, project, activity, conversationActivityAt) => {
      publishAgentOnBoard(state, summary, project, activity, conversationActivityAt);
    },
    emitFinished: (agentId) => {
      emitBoardLifecycle(state, { kind: "terminal_finished", agentId });
    },
  });
}

export async function syncMachinesFromHerdrOnBoard(
  state: BoardRuntimeState,
  deferReconnectRefresh = false,
): Promise<boolean> {
  if (!state.options.herdrClient.isConnected()) return false;
  const rawMachines = await state.options.herdrClient.listMachines();
  const diff = state.machines.sync(rawMachines, state.now().toISOString(), true);
  state.options.logger.registerRemoteMachines(diff.sanitizerEntries);
  for (const code of diff.removedCodes) removeMachineFromBoard(state, code);
  cancelDisconnectedMachineRetriesOnBoard(state);
  const willRefresh = diff.reconnectedCodes.length > 0 || diff.renamedCodes.length > 0;
  const skip =
    deferReconnectRefresh && willRefresh
      ? new Set(diff.reconnectedCodes)
      : undefined;
  syncPublishedReachabilityOnBoard(state, skip);
  return willRefresh;
}

export async function reconcileSingleTerminalOnBoard(
  state: BoardRuntimeState,
  terminal: HerdrTerminal,
): Promise<AgentId | null> {
  const result = await prepareTerminalOnBoard(state, terminal);
  if (result.status === "unknown_machine") return null;
  if (result.status === "removed") {
    syncOtherProjectsOnBoard(state);
    state.options.projectResolver.pruneInactiveRetries?.();
    return result.agentId;
  }
  const { prepared } = result;
  trackLineageOnBoard(state, prepared);
  applyPreparedOnBoard(state, prepared);
  if (state.backgroundWaitTracker.hasPendingHumanCheck(prepared.agentId)) {
    state.conversationActivityProbe.startRound(state, true);
  }
  syncOtherProjectsOnBoard(state, prepared.terminalId);
  state.options.projectResolver.pruneInactiveRetries?.();
  return prepared.agentId;
}

function pruneMissingAfterSnapshotOnState(params: {
  readonly state: BoardRuntimeState;
  readonly snapshot: HerdrSnapshotPayload;
  readonly seenAgentIds: ReadonlySet<AgentId>;
  readonly seenMachines: ReadonlySet<MachineCode>;
}): void {
  const { state } = params;
  pruneMissingAfterSnapshotForBoard({
    snapshot: params.snapshot,
    seenAgentIds: params.seenAgentIds,
    seenMachines: params.seenMachines,
    publishedByAgentId: state.publishedByAgentId,
    preRestartAgentIds: state.preRestartAgentIds,
    addressByAgentId: state.addressByAgentId,
    plainTerminals: state.plainTerminals,
    store: state.options.store,
    machines: state.machines,
    removeMissing: (agentId) => {
      removeAgentFromBoard(state, agentId, true, true);
      state.plainTerminals.remove(
        TerminalIdSchema.parse(agentId),
        state.eventBus,
        state.now().toISOString(),
      );
    },
  });
}

export async function applySnapshotToBoard(
  state: BoardRuntimeState,
  snapshot: HerdrSnapshotPayload,
): Promise<void> {
  state.machines.setLocalCore(snapshot.localCore);
  if (snapshot.machines.length > 0 || snapshot.source !== "missed") {
    const diff = state.machines.sync(
      snapshot.machines,
      state.now().toISOString(),
      snapshot.source !== "missed",
    );
    state.options.logger.registerRemoteMachines(diff.sanitizerEntries);
    for (const code of diff.removedCodes) removeMachineFromBoard(state, code);
    cancelDisconnectedMachineRetriesOnBoard(state);
  }
  const { seenAgentIds, liveAgentIds, seenMachines, preparedList } =
    await prepareSnapshotTerminalsBounded({
      terminals: snapshot.terminals,
      machines: state.machines,
      statusClearTracker: state.statusClearTracker,
      terminalsByAddress: state.terminalsByAddress,
      logger: state.options.logger,
      isRecognizedAgent: state.isRecognizedAgent,
      prepareTerminal: (t) => prepareTerminalOnBoard(state, t),
    });
  pruneMissingAfterSnapshotOnState({ state, snapshot, seenAgentIds, seenMachines });
  for (const prepared of preparedList) trackLineageOnBoard(state, prepared);
  for (const prepared of preparedList) applyPreparedOnBoard(state, prepared);
  syncOtherProjectsOnBoard(state);
  syncPublishedReachabilityOnBoard(state);
  emitBoardLifecycle(state, {
    kind: "snapshot_reconciled",
    liveAgentIds,
    connectedMachines: collectConnectedMachines({ snapshot, seenMachines, machines: state.machines }),
    isInitial: snapshot.source === "initial",
  });
  state.preRestartAgentIds.clear();
  state.options.projectResolver.pruneInactiveRetries?.();
  state.pruneExpiredCrashes();
}

export async function applyFactEventToBoard(
  state: BoardRuntimeState,
  event: HerdrFactEvent,
): Promise<void> {
  if (event.terminal === null) return;
  if (event.type === "removed") {
    state.statusClearTracker.cancel(event.terminal);
    const removedTerminal = state.terminalsByAddress.get(event.terminal);
    const info = state.machines.resolveForAddress(event.terminal);
    if (info !== null) {
      const ids = buildScopedIds(info.machineCode, parseHerdrAddress(event.terminal).rawLocalId);
      removeAgentFromBoard(state, ids.agentId, true, true);
      emitBoardLifecycle(state, { kind: "terminal_finished", agentId: ids.agentId });
      state.plainTerminals.remove(ids.terminalId, state.eventBus, state.now().toISOString());
      syncOtherProjectsOnBoard(state);
    }
    state.terminalsByAddress.delete(event.terminal);
    cancelProjectRetryIfUnusedOnBoard(state, info?.machineCode ?? null, removedTerminal);
    return;
  }
  const updated = applyFactEventToTerminal(state.terminalsByAddress.get(event.terminal), event);
  if (updated === null) {
    const info = event.type === "finished" ? state.machines.resolveForAddress(event.terminal) : null;
    if (info !== null) {
      const { agentId } = buildScopedIds(
        info.machineCode,
        parseHerdrAddress(event.terminal).rawLocalId,
      );
      emitBoardLifecycle(state, { kind: "terminal_finished", agentId });
    }
    return;
  }
  const deferred = state.statusClearTracker.tryDeferEvent(event.type, updated, () =>
    state.isRecognizedAgent(updated),
  );
  if (deferred) {
    state.terminalsByAddress.set(event.terminal, updated);
    return;
  }
  await reconcileSingleTerminalOnBoard(state, updated);
}
