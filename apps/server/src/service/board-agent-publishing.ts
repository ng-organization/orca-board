import {
  AgentIdSchema, DEFAULT_LOCAL_MACHINE_FALLBACK_NAME, TerminalIdSchema,
  buildRemoteProjectAliasTargets, resolveRemoteProjectAlias,
  type AgentId, type AgentProvider, type AgentSummary, type MachineCode,
  type ProjectSummary, type RemoteProjectAliasTarget, type RemoteRepoProjectId, type TerminalId,
} from "@orca-board/contract";
import type { ClaudeTurnStarterObservation } from "../adapters/claude-turn-starter.ts";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { createActivityThrottler, type ActivityThrottler } from "./activity-throttler.ts";
import {
  decorateAgentForPublish, publishLiveActivityOnBoard, restoreBoardLineageAndCrashes,
} from "./board-activity-events.ts";
import {
  BoardActivityTracker, DEFAULT_STALL_MINUTES, EMPTY_WORK_GROUP_BOARD_CONTEXT,
  type ActiveMergeTaskSummary, type WorkGroupBoardContext,
} from "./board-activity-state.ts";
import { BackgroundWaitTracker } from "./background-wait-tracker.ts";
import { BoardConversationRounds } from "./board-conversation-rounds.ts";
import { BoardStallJudgements } from "./board-stall-judgement.ts";
import { recognizeAgentProvider } from "./agent-recognition.ts";
import {
  buildScopedIds, durableSummaryEquals, parseHerdrAddress, projectSummaryEquals,
} from "./board-helpers.ts";
import { MachineRegistry, type PublishedEntry } from "./board-machine-registry.ts";
import { ProjectLineageTracker } from "./board-project-grouping.ts";
import type { ResolvedMachineTarget } from "./board-reconciler.ts";
import {
  projectAgentTerminal,
  type AgentLifecycleEvent, type AgentLifecycleListener, type BoardServiceOptions, type MarkReadResult,
} from "./board-terminal-screen.ts";
import type { BoardEventBus } from "./event-bus.ts";
import { NameLabelWriter } from "./name-label-writer.ts";
import { PlainTerminalRegistry } from "./plain-terminal-registry.ts";
import { SeenLabelWriter } from "./seen-label-writer.ts";
import { createStatusClearTracker, type StatusClearTracker } from "./status-clear-tracker.ts";

export interface BoardRuntimeState {
  readonly options: BoardServiceOptions;
  readonly now: () => Date;
  readonly throttler: ActivityThrottler;
  readonly statusClearTracker: StatusClearTracker;
  readonly machines: MachineRegistry;
  readonly nameLabelWriter: NameLabelWriter;
  readonly seenLabelWriter: SeenLabelWriter;
  readonly eventBus: BoardEventBus;
  readonly plainTerminals: PlainTerminalRegistry;
  readonly lineage: ProjectLineageTracker;
  readonly terminalsByAddress: Map<string, HerdrTerminal>;
  readonly addressByAgentId: Map<AgentId, string>;
  readonly publishedByAgentId: Map<AgentId, PublishedEntry>;
  readonly activitiesByAgentId: Map<AgentId, string | null>;
  readonly conversationSeqByAgentId: Map<AgentId, number>;
  readonly activityTracker: BoardActivityTracker;
  readonly backgroundWaitTracker: BackgroundWaitTracker;
  readonly conversationActivityProbe: BoardConversationRounds;
  readonly stallJudgements: BoardStallJudgements;
  activeMergeTasks: readonly ActiveMergeTaskSummary[];
  workGroupContext: WorkGroupBoardContext;
  readonly projectsById: Map<string, ProjectSummary>;
  readonly remoteProjectAliases: ReadonlyMap<RemoteRepoProjectId, RemoteProjectAliasTarget>;
  readonly preRestartAgentIds: Set<AgentId>;
  readonly lifecycleListeners: Set<AgentLifecycleListener>;
  readonly recognizeProvider: (terminal: HerdrTerminal, agentId: AgentId) => AgentProvider | null;
  readonly isRecognizedAgent: (terminal: HerdrTerminal) => boolean;
  readonly syncAndGetMachineInfo: (address: string) => Promise<ResolvedMachineTarget | null>;
  readonly syncOtherProjects: (excludeTerminalId?: TerminalId) => void;
  readonly pruneExpiredCrashes: () => void;
}

const DEFAULT_STATUS_CLEAR_GRACE_MS = 1000;

function buildIsRecognizedAgent(
  machines: MachineRegistry,
  recognizeProvider: BoardRuntimeState["recognizeProvider"],
): (terminal: HerdrTerminal) => boolean {
  return (terminal) => {
    const info = machines.resolveForAddress(terminal.address);
    if (info === null) return false;
    const { agentId } = buildScopedIds(
      info.machineCode,
      parseHerdrAddress(terminal.address).rawLocalId,
    );
    return recognizeProvider(terminal, agentId) !== null;
  };
}

function buildRecognizeProvider(options: BoardServiceOptions): BoardRuntimeState["recognizeProvider"] {
  return (terminal, agentId) =>
    recognizeAgentProvider({
      terminal,
      persistedProvider: options.store.getAgentRecord(agentId)?.provider ?? null,
      ...(options.extraKnownCommands !== undefined ? { extraCommands: options.extraKnownCommands } : {}),
    });
}

export function createBoardRuntimeState(
  options: BoardServiceOptions,
  callbacks: {
    readonly onClearGraceExpire: (address: string) => void;
    readonly syncAndGetMachineInfo: (address: string) => Promise<ResolvedMachineTarget | null>;
    readonly syncOtherProjects: (excludeTerminalId?: TerminalId) => void;
    readonly pruneExpiredCrashes: () => void;
    readonly scheduleTurnStarter?: (work: () => Promise<void>) => void;
  },
): BoardRuntimeState {
  const now = options.now ?? (() => new Date());
  const localMachineLabel = options.localMachineLabel ?? DEFAULT_LOCAL_MACHINE_FALLBACK_NAME;
  const machines = new MachineRegistry(options.store, localMachineLabel);
  const remoteProjectAliases = buildRemoteProjectAliasTargets(options.remoteAliases);
  const restored = restoreBoardLineageAndCrashes(options.store, now().toISOString(), remoteProjectAliases, localMachineLabel);
  const recognizeProvider = buildRecognizeProvider(options);
  const activityTracker = new BoardActivityTracker();
  const state: BoardRuntimeState = {
    options, now, machines, remoteProjectAliases, ...restored,
    terminalsByAddress: new Map<string, HerdrTerminal>(),
    statusClearTracker: createStatusClearTracker({
      graceMs: options.statusClearGraceMs ?? DEFAULT_STATUS_CLEAR_GRACE_MS,
      onExpire: callbacks.onClearGraceExpire,
    }),
    throttler: createActivityThrottler({
      throttleMs: options.activityThrottleMs,
      now: () => now().getTime(),
      emit: (agentId, activity) => { publishLiveActivityOnBoard(state, agentId, activity); },
    }),
    nameLabelWriter: new NameLabelWriter(options.herdrClient),
    seenLabelWriter: new SeenLabelWriter(options.herdrClient, options.logger),
    eventBus: options.eventBus,
    plainTerminals: new PlainTerminalRegistry(),
    addressByAgentId: new Map<AgentId, string>(),
    activitiesByAgentId: new Map<AgentId, string | null>(),
    conversationSeqByAgentId: new Map<AgentId, number>(),
    activityTracker,
    backgroundWaitTracker: new BackgroundWaitTracker(),
    conversationActivityProbe: new BoardConversationRounds(
      options,
      activityTracker,
      (agentId, turnStarter, noTranscript) => {
        const apply = () => {
          reconcileTurnStarterOnBoard(state, agentId, turnStarter, noTranscript === true);
        };
        if (callbacks.scheduleTurnStarter !== undefined) {
          callbacks.scheduleTurnStarter(() => {
            apply();
            return Promise.resolve();
          });
        } else {
          apply();
        }
      },
    ),
    stallJudgements: new BoardStallJudgements(options.limits?.stallMinutes ?? DEFAULT_STALL_MINUTES),
    activeMergeTasks: [],
    workGroupContext: EMPTY_WORK_GROUP_BOARD_CONTEXT,
    lifecycleListeners: new Set<AgentLifecycleListener>(),
    recognizeProvider,
    isRecognizedAgent: buildIsRecognizedAgent(machines, recognizeProvider),
    syncAndGetMachineInfo: callbacks.syncAndGetMachineInfo,
    syncOtherProjects: callbacks.syncOtherProjects,
    pruneExpiredCrashes: callbacks.pruneExpiredCrashes,
  };
  return state;
}

export function emitBoardLifecycle(state: BoardRuntimeState, event: AgentLifecycleEvent): void {
  for (const listener of state.lifecycleListeners) listener(event);
}

function dropAddressMappingOnBoard(state: BoardRuntimeState, agentId: AgentId): void {
  const addr = state.addressByAgentId.get(agentId);
  if (addr === undefined) return;
  state.statusClearTracker.cancel(addr);
  state.addressByAgentId.delete(agentId);
  state.terminalsByAddress.delete(addr);
}

function liveDecoratedFieldsChanged(prev: AgentSummary, next: AgentSummary): boolean {
  return (
    prev.lastActivityAt !== next.lastActivityAt ||
    JSON.stringify(prev.waitingOn ?? null) !== JSON.stringify(next.waitingOn ?? null) ||
    JSON.stringify(prev.anomaly ?? null) !== JSON.stringify(next.anomaly ?? null)
  );
}

export function publishAgentOnBoard(
  state: BoardRuntimeState,
  summary: AgentSummary,
  project: ProjectSummary,
  activity: string | null,
  conversationActivityAt?: string | null,
): void {
  state.projectsById.set(project.id, project);
  const prevEntry = state.publishedByAgentId.get(summary.id);
  const prevActivity = state.activitiesByAgentId.get(summary.id) ?? null;
  state.activitiesByAgentId.set(summary.id, activity);
  const convSeq = state.conversationSeqByAgentId.get(summary.id);
  const withConv: AgentSummary =
    convSeq !== undefined ? { ...summary, conversationSeq: convSeq } : summary;
  const decorated = decorateAgentForPublish(state, withConv, activity, convSeq, conversationActivityAt);
  state.publishedByAgentId.set(summary.id, { summary: decorated, project });
  const durableChanged =
    prevEntry === undefined ||
    !durableSummaryEquals(prevEntry.summary, decorated) ||
    !projectSummaryEquals(prevEntry.project, project);
  if (durableChanged) {
    state.throttler.cancel(decorated.id);
    state.eventBus.publishDurable(
      { kind: "agent_upserted", serverTime: state.now().toISOString(), project, agent: decorated },
      activity,
    );
    emitBoardLifecycle(state, {
      kind: "updated", agentId: decorated.id, status: decorated.status, statusSince: decorated.statusSince, turnSeq: decorated.turnSeq,
    });
    return;
  }
  if (prevActivity !== activity) {
    state.throttler.schedule(decorated.id, activity, decorated.status !== "working");
  } else if (liveDecoratedFieldsChanged(prevEntry.summary, decorated)) {
    state.eventBus.publishActivity(decorated.id, activity, {
      ...(decorated.lastActivityAt !== undefined ? { lastActivityAt: decorated.lastActivityAt } : {}),
      waitingOn: decorated.waitingOn ?? null,
      anomaly: decorated.anomaly ?? null,
    });
  }
}

function reconcileTurnStarterOnBoard(
  state: BoardRuntimeState,
  agentId: AgentId,
  turnStarter: ClaudeTurnStarterObservation | null,
  noTranscript: boolean,
): void {
  if (noTranscript) {
    state.backgroundWaitTracker.observeNoTranscript(agentId);
  }
  if (turnStarter === null) return;
  const address = state.addressByAgentId.get(agentId);
  const terminal = address !== undefined ? state.terminalsByAddress.get(address) : undefined;
  const entry = state.publishedByAgentId.get(agentId);
  if (terminal?.state !== "live" || entry === undefined) return;
  const stateWord = terminal.status?.state;
  if (stateWord !== "done" && stateWord !== "idle") return;
  if (!state.backgroundWaitTracker.hasPendingHumanCheck(agentId)) {
    state.backgroundWaitTracker.observeStarter(agentId, turnStarter);
    return;
  }
  const waitingForBackground = state.backgroundWaitTracker.evaluate(
    agentId,
    terminal,
    turnStarter,
    state.conversationActivityProbe.peekReadSeq(),
  );
  if (waitingForBackground) return;
  const machineInfo = state.machines.resolveForAddress(terminal.address);
  if (machineInfo === null) return;
  const outcome = projectAgentTerminal({
    terminal: state.lineage.withShownProjectName(terminal, entry.project),
    machineInfo,
    agentId,
    terminalId: entry.summary.terminalId,
    parentLabels: state.machines.extractParentLabels(terminal, entry.summary.machineCode),
    provider: entry.summary.provider,
    prevSummary: entry.summary,
    nowDate: state.now(),
    crashedAgentRetentionHours: state.options.crashedAgentRetentionHours,
    project: entry.project,
    store: state.options.store,
    ...(state.options.homeDir !== undefined ? { homeDir: state.options.homeDir } : {}),
    waitingForBackground,
    ...(state.options.extraKnownCommands !== undefined ? { extraKnownCommands: state.options.extraKnownCommands } : {}),
  });
  if (outcome.action === "publish") {
    publishAgentOnBoard(state, outcome.summary, outcome.project, outcome.activity);
  }
}

export function removeAgentFromBoard(
  state: BoardRuntimeState,
  agentId: AgentId,
  deletePersisted: boolean,
  dropTerminal = false,
): void {
  state.throttler.cancel(agentId);
  state.activitiesByAgentId.delete(agentId);
  state.conversationSeqByAgentId.delete(agentId);
  state.activityTracker.delete(agentId);
  state.backgroundWaitTracker.delete(agentId);
  state.conversationActivityProbe.delete(agentId);
  state.preRestartAgentIds.delete(agentId);
  if (dropTerminal) {
    dropAddressMappingOnBoard(state, agentId);
    state.lineage.delete(TerminalIdSchema.parse(agentId));
  } else {
    const addr = state.addressByAgentId.get(agentId);
    if (addr !== undefined) state.statusClearTracker.cancel(addr);
  }
  const existing = state.publishedByAgentId.get(agentId);
  const persisted = state.options.store.getAgentRecord(agentId);
  if (deletePersisted) state.options.store.deleteAgentRecord(agentId);
  if (existing !== undefined) state.publishedByAgentId.delete(agentId);
  const remappedPersistedId = resolveRemoteProjectAlias(
    persisted?.lastProjectId ?? null,
    null,
    state.remoteProjectAliases,
  ).projectId;
  const projectId = existing?.summary.projectId ?? remappedPersistedId;
  if (projectId !== null && (existing !== undefined || persisted !== null)) {
    state.eventBus.publishDurable({
      kind: "agent_removed",
      serverTime: state.now().toISOString(),
      agentId,
      projectId,
    });
    emitBoardLifecycle(state, { kind: "removed", agentId });
  }
}

export function removeMachineFromBoard(
  state: BoardRuntimeState,
  machineCode: MachineCode,
): void {
  const ids = new Set<AgentId>();
  for (const [id, entry] of state.publishedByAgentId.entries()) {
    if (entry.summary.machineCode === machineCode) ids.add(id);
  }
  for (const id of [...state.addressByAgentId.keys(), ...state.preRestartAgentIds]) {
    if (id.startsWith(`${machineCode}:`)) ids.add(id);
  }
  state.lineage.deleteForMachine(machineCode);
  state.options.projectResolver.cancelRetriesForMachine?.(machineCode);
  for (const id of ids) removeAgentFromBoard(state, id, true, true);
  const removedPlain = state.plainTerminals.removeForMachine(
    machineCode,
    state.eventBus,
    state.now().toISOString(),
  );
  for (const tid of removedPlain) dropAddressMappingOnBoard(state, AgentIdSchema.parse(tid));
  state.syncOtherProjects();
}

export function markAgentReadOnBoard(
  state: BoardRuntimeState,
  agentId: AgentId,
  upToTurn?: number,
): MarkReadResult {
  const entry = state.publishedByAgentId.get(agentId);
  const record = state.options.store.getAgentRecord(agentId);
  if (entry === undefined || record === null) return { ok: false, code: "AGENT_NOT_FOUND" };
  const nextRead = Math.max(record.readUpToTurn, upToTurn ?? Math.max(entry.summary.turnSeq, 1));
  const nowIso = state.now().toISOString();
  state.options.store.updateAgentReadUpToTurn(agentId, nextRead, nowIso);
  let nextSummary = entry.summary;
  let changed = false;
  if (entry.summary.status === "new_reply" && nextRead >= Math.max(entry.summary.turnSeq, 1)) {
    nextSummary = { ...entry.summary, status: "idle", waitingKind: null, statusSince: nowIso };
    changed = true;
    publishAgentOnBoard(state, nextSummary, entry.project, state.activitiesByAgentId.get(agentId) ?? null);
  }
  const hcAddress = state.addressByAgentId.get(agentId);
  state.seenLabelWriter.syncOnMarkRead({
    agentId,
    hcAddress,
    terminal: hcAddress !== undefined ? state.terminalsByAddress.get(hcAddress) : undefined,
    upToTurn,
  });
  emitBoardLifecycle(state, { kind: "marked_read", agentId });
  state.options.logger.operation("agent_marked_read", { agentId, readUpToTurn: nextRead, changed });
  return { ok: true, output: { agentId, readUpToTurn: nextRead, status: nextSummary.status, changed } };
}
