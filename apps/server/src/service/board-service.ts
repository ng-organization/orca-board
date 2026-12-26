import {
  type AgentId, type DeviceId, type Identity, type ListAgentsOutput, type MachineCode, type ProjectGroup,
  type QuestionId, type QuestionsChangedEvent, type RemoteProjectAliasTarget,
  type RemoteRepoProjectId, type Segment5BoardEvent, type TerminalId,
} from "@orca-board/contract";
import { HerdrSizeEventDataSchema, type HerdrFactEvent, type HerdrSnapshotPayload } from "../adapters/herdr-types.ts";
import { createBoardRuntimeState, markAgentReadOnBoard, removeAgentFromBoard, type BoardRuntimeState } from "./board-agent-publishing.ts";
import { filterProjectGroupsForIdentity } from "./board-helpers.ts";
import type { MachineRuntimeInfo } from "./board-machine-registry.ts";
import { isDirectoryActiveOnBoard, reconcileTerminalsForResolvedDirectoryOnBoard } from "./board-project-retry-sync.ts";
import { BoardWorkQueue } from "./board-work-queue.ts";
import {
  applyFactEventToBoard, applySnapshotToBoard, reconcileSingleTerminalOnBoard,
  syncMachinesFromHerdrOnBoard, syncOtherProjectsOnBoard, syncPublishedReachabilityOnBoard,
} from "./board-snapshot-apply.ts";
import {
  executeReadTerminalScreen, lookupAgentRuntime, lookupTerminalRuntime,
  type AgentLifecycleEvent, type AgentLifecycleListener, type AgentRuntimeTarget,
  type BoardService, type BoardServiceOptions, type MarkReadResult, type PinTerminalResult,
  type ReadTerminalScreenOptions, type ReadTerminalScreenResult, type RenameAgentResult, type ResizeTerminalScreenResult,
  type SendTerminalScreenInputResult, type TerminalRuntimeTarget,
} from "./board-terminal-screen.ts";
import { executeRenameAgent } from "./board-agent-rename.ts";
import { executePinTerminal } from "./board-terminal-pin.ts";
import {
  applyActiveMergeTasksOnBoard, applyConversationUpdatedOnBoard, applyStallRoundOnBoard,
  applyWorkGroupContextOnBoard, buildOwnerProjectGroupsOnBoard,
} from "./board-activity-events.ts";
import type { ActiveMergeTaskSummary, WorkGroupBoardContext } from "./board-activity-state.ts";
import type { StallRound } from "./board-stall-judgement.ts";
import { executeWatchTerminalScreen, type WatchTerminalScreenResult } from "./terminal-screen-stream.ts";
import { TerminalScreenStreamRegistry, executeResizeTerminalScreen, executeSendTerminalScreenInput } from "./terminal-screen-stream-registry.ts";

export type { AgentLifecycleEvent, AgentLifecycleListener, AgentRuntimeTarget, BoardService, PinTerminalResult, ReadTerminalScreenResult, RenameAgentResult };

class BoardServiceImpl implements BoardService {
  private readonly state: BoardRuntimeState;
  private readonly screenStreams = new TerminalScreenStreamRegistry();
  private readonly workQueue: BoardWorkQueue;
  private timedPollRunning = false;
  private machinePollTimer: NodeJS.Timeout | null = null;
  private crashPruneTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private unsubscribeProjectResolved: (() => void) | null = null;

  constructor(options: BoardServiceOptions) {
    this.workQueue = new BoardWorkQueue(options.logger);
    this.state = createBoardRuntimeState(options, {
      onClearGraceExpire: (addr) => {
        this.workQueue.schedule("status_clear", async () => {
          const latest = this.state.terminalsByAddress.get(addr);
          const { statusClearTracker } = this.state;
          if (!statusClearTracker.isClosed() && latest?.state === "live" && latest.status === null) {
            await reconcileSingleTerminalOnBoard(this.state, latest);
          }
        });
      },
      syncAndGetMachineInfo: async (address) => {
        await syncMachinesFromHerdrOnBoard(this.state);
        return this.state.machines.resolveForAddress(address);
      },
      syncOtherProjects: (excludeId) => { syncOtherProjectsOnBoard(this.state, excludeId); },
      pruneExpiredCrashes: () => { this.pruneExpiredCrashesOnce(); },
      scheduleTurnStarter: (work) => {
        this.workQueue.schedule("turn_starter", () => (this.isStopped() ? Promise.resolve() : work()));
      },
    });
  }

  private isStopped(): boolean { return this.stopped; }

  async start(): Promise<void> {
    this.state.options.projectResolver.setRetryActiveChecker?.((machineCode, cwd) =>
      isDirectoryActiveOnBoard(this.state, machineCode, cwd),
    );
    this.unsubscribeProjectResolved?.();
    this.unsubscribeProjectResolved =
      this.state.options.projectResolver.onProjectResolved?.((event) => {
        this.workQueue.schedule("project_resolved", () =>
          reconcileTerminalsForResolvedDirectoryOnBoard(
            this.state,
            event.machineCode,
            event.cwd,
            (terminal) => reconcileSingleTerminalOnBoard(this.state, terminal),
          ),
        );
      }) ?? null;
    await this.state.options.herdrClient.start({
      onSnapshot: (snapshot: HerdrSnapshotPayload) => {
        if (this.isStopped()) return Promise.resolve();
        for (const t of snapshot.terminals) this.state.seenLabelWriter.observe(t);
        return this.workQueue.enqueue("snapshot", async () => {
          if (this.isStopped()) return;
          await applySnapshotToBoard(this.state, snapshot);
          this.state.conversationActivityProbe.startRound(this.state);
        });
      },
      onEvent: (event: HerdrFactEvent) => {
        if (this.isStopped()) return Promise.resolve();
        if (event.type === "size" && event.terminal !== null) {
          const parsed = HerdrSizeEventDataSchema.safeParse(event.data);
          if (parsed.success) this.screenStreams.notifyTerminalSize(event.terminal, parsed.data.cols, parsed.data.rows);
        }
        this.state.seenLabelWriter.observeEvent(event, this.state.terminalsByAddress);
        return this.workQueue.enqueue("event", () => (this.isStopped() ? Promise.resolve() : applyFactEventToBoard(this.state, event)));
      },
    });
    this.machinePollTimer = setInterval(() => {
      if (this.timedPollRunning) {
        this.state.conversationActivityProbe.startRound(this.state);
        return;
      }
      this.timedPollRunning = true;
      this.pollMachinesOnce()
        .catch((err: unknown) => { this.state.options.logger.debug("machine_poll_failed", { error: err }); })
        .finally(() => { this.timedPollRunning = false; });
    }, this.state.options.machinePollIntervalMs);
    this.crashPruneTimer = setInterval(() => { this.pruneExpiredCrashesOnce(); }, 60_000);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.state.conversationActivityProbe.stop();
    if (this.machinePollTimer !== null) { clearInterval(this.machinePollTimer); this.machinePollTimer = null; }
    if (this.crashPruneTimer !== null) { clearInterval(this.crashPruneTimer); this.crashPruneTimer = null; }
    this.unsubscribeProjectResolved?.();
    this.unsubscribeProjectResolved = null;
    this.state.options.projectResolver.setRetryActiveChecker?.(() => false);
    this.state.options.projectResolver.pruneInactiveRetries?.();
    this.state.nameLabelWriter.markStopping();
    this.state.seenLabelWriter.markStopping();
    this.state.statusClearTracker.close();
    this.screenStreams.closeAll();
    await this.state.options.herdrClient.close();
    // A finished label write queues its merge, so wait for writes before the queue.
    await this.state.nameLabelWriter.waitIdle();
    await this.workQueue.waitIdle();
    await this.state.seenLabelWriter.waitIdle();
    this.state.statusClearTracker.close();
    this.state.throttler.close();
    this.state.eventBus.closeAllSubscribers();
  }

  private buildOwnerProjectGroups(): ProjectGroup[] {
    return buildOwnerProjectGroupsOnBoard(this.state);
  }

  listAgents(identity: Identity): ListAgentsOutput {
    return {
      serverTime: this.state.now().toISOString(),
      latestSeq: this.state.eventBus.getLatestSeq(),
      projects: filterProjectGroupsForIdentity(this.buildOwnerProjectGroups(), identity),
      stallMinutes: this.state.stallJudgements.stallMinutes,
    };
  }

  markAgentRead(agentId: AgentId, upToTurn?: number): MarkReadResult {
    return markAgentReadOnBoard(this.state, agentId, upToTurn);
  }

  renameAgent(agentId: AgentId, rawName: string): Promise<RenameAgentResult> {
    return executeRenameAgent({
      state: this.state, runtime: this.getAgentRuntime(agentId), agentId, rawName,
      enqueueWork: (work) => this.workQueue.enqueue("rename", work),
    });
  }

  pinTerminal(terminalId: TerminalId, pinned: boolean): Promise<PinTerminalResult> {
    return executePinTerminal({
      state: this.state, target: this.getTerminalRuntime(terminalId), terminalId, pinned,
      enqueueWork: (work) => this.workQueue.enqueue("pin", work),
    });
  }

  subscribeEvents(afterSeq: number | undefined, signal?: AbortSignal, deviceId?: DeviceId | null): AsyncGenerator<Segment5BoardEvent, void, void> {
    return this.state.eventBus.subscribe(
      afterSeq,
      {
        getSnapshotProjects: () => this.buildOwnerProjectGroups(),
        getLiveAgents: () => this.buildOwnerProjectGroups().flatMap((project) => project.agents),
        getStallMinutes: () => this.state.stallJudgements.stallMinutes,
      },
      signal, deviceId,
    );
  }

  closeDeviceSubscribers(deviceId: DeviceId): number {
    return this.state.eventBus.closeSubscribersForDevice(deviceId);
  }

  listMachineStates(): readonly MachineRuntimeInfo[] {
    return this.state.machines.list();
  }

  getMachineLabel(machineCode: MachineCode): string | null {
    return this.state.machines.getMachineLabel(machineCode);
  }

  getLocalCoreId(): string | null {
    return this.state.machines.getLocalCoreId();
  }

  async pollMachinesOnce(): Promise<void> {
    // Conversation files are read beside the queue: they must never hold up a status (#1356).
    this.state.conversationActivityProbe.startRound(this.state);
    await this.workQueue.enqueue("machine_poll", async () => {
      if (this.isStopped() || !(await syncMachinesFromHerdrOnBoard(this.state, true))) return;
      try {
        const startedMs = Date.now();
        const listed = await this.state.options.herdrClient.listTerminals(true);
        for (const t of listed.terminals) this.state.seenLabelWriter.observe(t);
        await applySnapshotToBoard(this.state, {
          source: "reconnect", seq: this.state.eventBus.getLatestSeq(),
          terminals: listed.terminals, machines: listed.machines, listDurationMs: Date.now() - startedMs,
        });
      } catch (err: unknown) {
        syncPublishedReachabilityOnBoard(this.state);
        throw err;
      }
    });
  }

  pruneExpiredCrashesOnce(): void {
    const nowIso = this.state.now().toISOString();
    let removedAny = false;
    for (const record of this.state.options.store.listAgentRecords()) {
      if (record.crashExpiresAt !== null && record.crashExpiresAt <= nowIso) {
        this.state.lineage.delete(record.terminalId);
        removeAgentFromBoard(this.state, record.agentId, true);
        removedAny = true;
      }
    }
    if (removedAny) syncOtherProjectsOnBoard(this.state);
  }

  getAgentRuntime(agentId: AgentId): AgentRuntimeTarget | null {
    return lookupAgentRuntime({
      agentId, publishedByAgentId: this.state.publishedByAgentId, addressByAgentId: this.state.addressByAgentId,
      terminalsByAddress: this.state.terminalsByAddress, machines: this.state.machines,
    });
  }

  getTerminalRuntime(terminalId: TerminalId): TerminalRuntimeTarget | null {
    return lookupTerminalRuntime({
      terminalId, plainTerminals: this.state.plainTerminals, publishedByAgentId: this.state.publishedByAgentId,
      addressByAgentId: this.state.addressByAgentId, terminalsByAddress: this.state.terminalsByAddress, machines: this.state.machines,
    });
  }

  getRemoteProjectAliases(): ReadonlyMap<RemoteRepoProjectId, RemoteProjectAliasTarget> {
    return this.state.remoteProjectAliases;
  }

  notifyConversationUpdated(agentId: AgentId, conversationSeq: number): void {
    applyConversationUpdatedOnBoard(this.state, agentId, conversationSeq);
  }

  updateActiveMergeTasks(tasks: readonly ActiveMergeTaskSummary[]): void { applyActiveMergeTasksOnBoard(this.state, tasks); }
  updateWorkGroupContext(context: WorkGroupBoardContext): void { applyWorkGroupContextOnBoard(this.state, context); }

  applyStallRound(round: StallRound): void { applyStallRoundOnBoard(this.state, round); }

  notifyQuestionsChanged(changeKind: QuestionsChangedEvent["changeKind"], questionId: QuestionId | null, pendingCount: number): void {
    this.state.eventBus.publishQuestionsChanged(changeKind, questionId, pendingCount);
  }

  onAgentLifecycleChange(listener: AgentLifecycleListener): () => void {
    this.state.lifecycleListeners.add(listener);
    return () => { this.state.lifecycleListeners.delete(listener); };
  }

  readTerminalScreen(terminalId: TerminalId, lines: number | undefined, options: ReadTerminalScreenOptions): Promise<ReadTerminalScreenResult> {
    return executeReadTerminalScreen({
      target: this.getTerminalRuntime(terminalId), terminalId, lines,
      lane: options.lane,
      herdrClient: this.state.options.herdrClient, now: this.state.now,
    });
  }

  watchTerminalScreen(
    terminalId: TerminalId,
    signal?: AbortSignal,
    dims?: { readonly cols: number; readonly rows: number },
    deviceId?: DeviceId | null,
  ): Promise<WatchTerminalScreenResult> {
    return executeWatchTerminalScreen({
      target: this.getTerminalRuntime(terminalId), terminalId,
      ...(dims !== undefined ? { cols: dims.cols, rows: dims.rows } : {}),
      deviceId: deviceId ?? null,
      registry: this.screenStreams, herdrClient: this.state.options.herdrClient, signal,
    });
  }

  resizeTerminalScreen(
    terminalId: TerminalId, streamId: string, cols: number, rows: number, deviceId?: DeviceId | null,
  ): Promise<ResizeTerminalScreenResult> {
    return executeResizeTerminalScreen({
      target: this.getTerminalRuntime(terminalId), terminalId, streamId, cols, rows,
      deviceId: deviceId ?? null,
      registry: this.screenStreams, herdrClient: this.state.options.herdrClient,
    });
  }

  sendTerminalScreenInput(
    terminalId: TerminalId, streamId: string, data: string, deviceId?: DeviceId | null,
  ): Promise<SendTerminalScreenInputResult> {
    return Promise.resolve(
      executeSendTerminalScreenInput({
        target: this.getTerminalRuntime(terminalId),
        terminalId,
        streamId,
        data,
        deviceId: deviceId ?? null,
        registry: this.screenStreams,
      }),
    );
  }
}

export function createBoardService(options: BoardServiceOptions): BoardService {
  return new BoardServiceImpl(options);
}
