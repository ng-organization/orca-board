import { LOCAL_MACHINE_CODE, type AgentId, type MachineCode } from "@orca-board/contract";
import type { LocatedSession } from "../adapters/conversation-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { isRemoteReadTimeout, type FileFingerprint } from "../adapters/remote-file-tail-batch.ts";
import { REMOTE_TURN_STARTER_BATCH_SIZE } from "../adapters/remote-turn-starter-batch.ts";
import type { ActivityThrottler } from "./activity-throttler.ts";
import type { BackgroundWaitTracker } from "./background-wait-tracker.ts";
import {
  decorateAgentForPublish, emitLiveDiff, snapshotBoardLiveFields, type BoardActivityEventState,
} from "./board-activity-events.ts";
import type { BoardActivityTracker, ConversationTimes } from "./board-activity-tracker.ts";
import {
  BoardConversationActivityProbe, describeReadFailure, type BoardConversationActivityProbeOptions,
  type ConversationActivityReading, type RemoteActivityItem,
} from "./board-conversation-activity.ts";
import type { MachineRegistry, PublishedEntry } from "./board-machine-registry.ts";
import type { ProjectLineageTracker } from "./board-project-grouping.ts";
import { projectLiveTerminal } from "./board-reconciler.ts";
import type { AgentLifecycleListener, BoardServiceOptions } from "./board-terminal-screen.ts";
import type { ConversationActivityTarget } from "./conversation-session-finder.ts";

const LOCAL_READ_CONCURRENCY = 8;
/** After this many failed rounds in a row the file counts as unreadable, not as "not read yet". */
const FAILED_READS_BEFORE_UNREADABLE = 3;

export type KnownConversationActivityFn = (target: ConversationActivityTarget) => string | null;

type RoundBoardState = BoardActivityEventState & {
  readonly machines: MachineRegistry;
  readonly backgroundWaitTracker?: BackgroundWaitTracker;
  readonly lineage?: ProjectLineageTracker;
  readonly options?: Pick<BoardServiceOptions, "store" | "crashedAgentRetentionHours" | "homeDir" | "extraKnownCommands">;
  readonly publishedByAgentId: Map<AgentId, PublishedEntry>;
  readonly activitiesByAgentId: Map<AgentId, string | null>;
  readonly throttler?: ActivityThrottler;
  readonly lifecycleListeners?: ReadonlySet<AgentLifecycleListener>;
};

/** One agent's reads. A removed agent drops its entry, which voids reads still under way. */
interface AgentReads {
  /** Without the store's time: this goes in with every terminal listing as activity really seen. */
  lastActivityAt: string | null;
  failedInARow: number;
  /** Which lookup this was, counting up; 0 when never looked up. */
  lookedUpAs: number;
  starterAskedAs: number;
  /** From the store, used while the remote lookup is temporarily unavailable. */
  fallbackSession: LocatedSession | null;
}

interface RoundItem {
  readonly target: ConversationActivityTarget;
  readonly reads: AgentReads;
}

interface RemoteMachine {
  readonly machineCode: MachineCode;
  readonly machineName: string;
}

/**
 * Reads conversation files beside the board's work queue. Every machine has its own
 * lanes; a lane still busy with its last round skips the new one. Results touch board
 * data only in `applyReadings`, which never waits for anything.
 */
export class BoardConversationRounds {
  private readonly files: BoardConversationActivityProbe;
  private readonly tracker: BoardActivityTracker;
  private readonly logger: ServerLogger;
  private readonly readsByAgent = new Map<AgentId, AgentReads>();
  private readonly busyLanes = new Set<string>();
  private lookupCount = 0;
  private starterAskCount = 0;
  private stopped = false;

  constructor(options: BoardConversationActivityProbeOptions, tracker: BoardActivityTracker) {
    this.files = new BoardConversationActivityProbe(options);
    this.tracker = tracker;
    this.logger = options.logger;
  }

  /** What the last read found, at once; an agent never read before starts waiting for one. */
  probe(target: ConversationActivityTarget): string | null {
    const { lastActivityAt } = this.readsOf(target);
    // The terminal may have switched to a program without readable conversations.
    if (!this.files.sessions.canRead(target)) this.tracker.settleFirstRead(target.agentId);
    return lastActivityAt;
  }

  delete(agentId: AgentId): void {
    this.readsByAgent.delete(agentId);
    this.files.delete(agentId);
  }

  /** Reads under way are not waited for; whatever they bring back is dropped. */
  stop(): void {
    this.stopped = true;
    this.readsByAgent.clear();
    this.files.clear();
  }

  startRound(state: RoundBoardState): void {
    if (this.stopped) return;
    for (const [machineCode, items] of this.collectItems(state)) {
      if (machineCode === LOCAL_MACHINE_CODE) {
        this.runLane("local", () => this.readLocalItems(state, items));
        continue;
      }
      const info = items[0]?.target.machineInfo;
      if (info?.machineConnected !== true || info.hcMachineName === null) {
        const nowMs = state.now().getTime();
        this.applyReadings(state, items, items.map(({ target }) => this.files.readStored(target, nowMs)));
        continue;
      }
      this.startRemoteRound(state, { machineCode, machineName: info.hcMachineName }, items);
    }
  }

  private readsOf(target: ConversationActivityTarget): AgentReads {
    const existing = this.readsByAgent.get(target.agentId);
    if (existing !== undefined) return existing;
    const created: AgentReads = { lastActivityAt: null, failedInARow: 0, lookedUpAs: 0, starterAskedAs: 0, fallbackSession: null };
    this.readsByAgent.set(target.agentId, created);
    if (this.files.sessions.canRead(target)) this.tracker.awaitFirstRead(target.agentId);
    return created;
  }

  private collectItems(state: RoundBoardState): Map<MachineCode, RoundItem[]> {
    const byMachine = new Map<MachineCode, RoundItem[]>();
    for (const { summary } of state.publishedByAgentId.values()) {
      const address = state.addressByAgentId.get(summary.id);
      if (address === undefined) continue;
      const terminal = state.terminalsByAddress.get(address);
      const machineInfo = state.machines.resolveForAddress(address);
      if (terminal?.state !== "live" || machineInfo === null) continue;
      const target = { agentId: summary.id, provider: summary.provider, terminal, machineInfo };
      if (!this.files.sessions.canRead(target)) continue;
      const items = byMachine.get(machineInfo.machineCode) ?? [];
      items.push({ target, reads: this.readsOf(target) });
      byMachine.set(machineInfo.machineCode, items);
    }
    return byMachine;
  }

  /** Starts the lane unless its last round is still under way. */
  private runLane(lane: string, work: () => Promise<void>): boolean {
    if (this.busyLanes.has(lane)) return false;
    this.busyLanes.add(lane);
    work()
      .catch((err: unknown) => {
        this.logger.debug("board_conversation_round_failed", { reason: describeReadFailure(err) });
      })
      .finally(() => { this.busyLanes.delete(lane); });
    return true;
  }

  private async readLocalItems(state: RoundBoardState, items: readonly RoundItem[]): Promise<void> {
    const pending = [...items];
    const readNext = async (): Promise<void> => {
      for (let item = pending.shift(); item !== undefined && !this.stopped; item = pending.shift()) {
        const stopSeq = state.backgroundWaitTracker?.currentLocalTurnStarterStopSeq(item.target.agentId) ?? null;
        const reading = await this.files.readLocal(item.target, () => state.now().getTime());
        this.applyReadings(state, [item], [reading], [stopSeq]);
      }
    };
    await Promise.all(Array.from({ length: LOCAL_READ_CONCURRENCY }, readNext));
  }

  /**
   * One command reads all files already found. Agents without a file are looked up one by
   * one on a lane of their own, so at most one read and one lookup ever sit in the
   * per-machine queue that conversation pages share.
   */
  private startRemoteRound(state: RoundBoardState, machine: RemoteMachine, items: readonly RoundItem[]): void {
    const readable = this.withSessions(items);
    const readStarted = readable.length > 0 && this.runLane(`${machine.machineCode}:read`, () => this.readRemote(state, machine, readable));
    const unlocated = items.filter(({ target }) => this.files.sessions.peekSession(target) === null);
    if (unlocated.length === 0) return;
    this.runLane(`${machine.machineCode}:locate`, async () => {
      await this.locateRemote(state, unlocated);
      const found = this.withSessions(unlocated);
      if (readStarted || found.length === 0) return;
      this.runLane(`${machine.machineCode}:read`, () => this.readRemote(state, machine, found));
    });
  }

  private withSessions(items: readonly RoundItem[]): readonly (RoundItem & RemoteActivityItem)[] {
    return items.flatMap((item) => {
      const session = this.isCurrent(item) ? (this.files.sessions.peekSession(item.target) ?? item.reads.fallbackSession) : null;
      return session === null ? [] : [{ ...item, session }];
    });
  }

  /**
   * Agents looked up longest ago go first. A machine that does not answer ends the pass for
   * everyone: asking on would only wait for one time-out after another. Those left are read
   * from the session the store remembers; only without one does the round count as failed.
   */
  private async locateRemote(state: RoundBoardState, items: readonly RoundItem[]): Promise<void> {
    const queue = [...items].sort((a, b) => a.reads.lookedUpAs - b.reads.lookedUpAs);
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
      if (!this.isCurrent(item)) continue;
      this.lookupCount += 1;
      item.reads.lookedUpAs = this.lookupCount;
      const lookup = await this.files.sessions.lookupSession(item.target);
      if (lookup.unanswered) {
        const missed = [item, ...queue].filter(({ target, reads }) => {
          reads.fallbackSession = this.files.sessions.storedSession(target) ?? reads.fallbackSession;
          return reads.fallbackSession === null;
        });
        this.applyReadings(state, missed, missed.map(() => ({ kind: "failed", lastActivityAt: null })));
        return;
      }
      item.reads.fallbackSession = lookup.kind === "found" ? lookup.session : null;
      if (lookup.kind === "found") continue;
      this.applyReadings(state, [item], [{ kind: lookup.kind === "none" ? "read" : "failed", lastActivityAt: null }]);
    }
  }

  private async readRemote(
    state: RoundBoardState, machine: RemoteMachine, items: readonly (RoundItem & RemoteActivityItem)[],
  ): Promise<void> {
    let readings: readonly ConversationActivityReading[];
    try {
      readings = await this.files.readRemoteBatch(machine, items, () => state.now().getTime());
    } catch (err: unknown) {
      this.logger.debug("board_conversation_batch_failed", {
        machineCode: machine.machineCode, files: items.length, reason: describeReadFailure(err),
        timedOut: isRemoteReadTimeout(err),
      });
      readings = items.map(() => ({ kind: "failed", lastActivityAt: null }));
    }
    this.applyReadings(state, items, readings);
    this.maybeStartRemoteStarterLane(state, machine, items, readings);
  }

  private maybeStartRemoteStarterLane(
    state: RoundBoardState,
    machine: RemoteMachine,
    items: readonly (RoundItem & RemoteActivityItem)[],
    readings: readonly ConversationActivityReading[],
  ): void {
    const tracker = state.backgroundWaitTracker;
    if (tracker === undefined) return;
    const toAsk: { readonly item: RoundItem & RemoteActivityItem; readonly stopSeq: number; readonly fingerprint: FileFingerprint }[] = [];
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      const reading = readings[index];
      if (item === undefined || reading?.kind !== "read" || item.session.provider !== "claude_code" || !this.isCurrent(item)) {
        continue;
      }
      const stopSeq = tracker.currentLocalTurnStarterStopSeq(item.target.agentId);
      if (stopSeq === null) continue;
      const fingerprint = this.files.remoteFileFingerprint(machine.machineCode, item.session);
      if (fingerprint === null) continue;
      const cached = this.files.cachedRemoteTurnStarter(machine.machineCode, item.session, fingerprint);
      if (cached !== null) {
        if (tracker.applyLocalTurnStarter(item.target.agentId, stopSeq, cached)) {
          this.republishReleasedAgent(state, item.target.agentId);
        }
        continue;
      }
      toAsk.push({ item, stopSeq, fingerprint });
    }
    if (toAsk.length === 0) return;
    toAsk.sort((a, b) => a.item.reads.starterAskedAs - b.item.reads.starterAskedAs);
    const batch = toAsk.slice(0, REMOTE_TURN_STARTER_BATCH_SIZE);
    this.runLane(`${machine.machineCode}:starter`, async () => {
      for (const entry of batch) {
        this.starterAskCount += 1;
        entry.item.reads.starterAskedAs = this.starterAskCount;
      }
      await this.fetchRemoteTurnStarters(state, machine, batch);
    });
  }

  private async fetchRemoteTurnStarters(
    state: RoundBoardState,
    machine: RemoteMachine,
    batch: readonly { readonly item: RoundItem & RemoteActivityItem; readonly stopSeq: number; readonly fingerprint: FileFingerprint }[],
  ): Promise<void> {
    const tracker = state.backgroundWaitTracker;
    if (tracker === undefined) return;
    const answers = await this.files.readRemoteTurnStarters(machine, batch.map(({ item }) => item));
    for (let index = 0; index < batch.length; index += 1) {
      const entry = batch[index];
      const answer = answers[index];
      if (entry === undefined || answer === undefined) continue;
      const { agentId } = entry.item.target;
      if (!this.isCurrent(entry.item)) {
        if (!this.readsByAgent.has(agentId)) this.files.delete(agentId);
        continue;
      }
      if (answer.kind === "invalid") continue;
      const cached = answer.kind === "no_py"
        ? { ...entry.fingerprint, starter: "unknown" as const }
        : { ...answer.fingerprint, starter: answer.starter };
      this.files.setRemoteTurnStarter(agentId, machine.machineCode, entry.item.session, cached);
      if (tracker.applyLocalTurnStarter(agentId, entry.stopSeq, cached.starter)) {
        this.republishReleasedAgent(state, agentId);
      }
    }
  }

  private isCurrent({ target, reads }: RoundItem): boolean {
    return !this.stopped && this.readsByAgent.get(target.agentId) === reads;
  }

  /** Synchronous on purpose. Takes back nothing but the time from the store; status and name are not touched. */
  private applyReadings(
    state: RoundBoardState,
    items: readonly RoundItem[],
    readings: readonly ConversationActivityReading[],
    stopSeqs?: readonly (number | null)[],
  ): void {
    const changes: { readonly agentId: AgentId; readonly times: ConversationTimes; readonly settles: boolean }[] = [];
    items.forEach((item, index) => {
      const reading = readings[index];
      const { agentId } = item.target;
      if (reading === undefined || !this.isCurrent(item)) {
        // The read may have cached files for an agent that has left meanwhile.
        if (!this.readsByAgent.has(agentId)) this.files.delete(agentId);
        return;
      }
      if (reading.kind === "read") item.reads.failedInARow = 0;
      if (reading.kind === "failed") item.reads.failedInARow += 1;
      const unreadable = reading.kind === "failed" && item.reads.failedInARow >= FAILED_READS_BEFORE_UNREADABLE;
      const { lastActivityAt, storedAt } = reading;
      const standIn = unreadable && storedAt === undefined ? this.files.readStored(item.target, state.now().getTime()).storedAt : storedAt;
      item.reads.lastActivityAt = lastActivityAt ?? item.reads.lastActivityAt;
      changes.push({ agentId, times: { lastActivityAt, storedAt: standIn }, settles: reading.kind === "read" || unreadable });
    });
    const hasNews = changes.some(({ agentId, times, settles }) =>
      (settles && this.tracker.isAwaitingFirstRead(agentId)) || this.tracker.changesActivity(agentId, times));
    const prev = hasNews ? snapshotBoardLiveFields(state) : null;
    for (const { agentId, times, settles } of changes) {
      this.tracker.recordConversationActivity(agentId, times);
      if (settles) this.tracker.settleFirstRead(agentId);
    }
    if (prev !== null) emitLiveDiff(state, prev, true);
    this.applyLocalTurnStarters(state, items, readings, stopSeqs);
  }

  private applyLocalTurnStarters(
    state: RoundBoardState,
    items: readonly RoundItem[],
    readings: readonly ConversationActivityReading[],
    stopSeqs?: readonly (number | null)[],
  ): void {
    const tracker = state.backgroundWaitTracker;
    if (tracker === undefined || stopSeqs === undefined) return;
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      const reading = readings[index];
      const stopSeq = stopSeqs[index] ?? null;
      if (item === undefined || reading?.turnStarter === undefined || stopSeq === null || !this.isCurrent(item)) continue;
      if (!tracker.applyLocalTurnStarter(item.target.agentId, stopSeq, reading.turnStarter)) continue;
      this.republishReleasedAgent(state, item.target.agentId);
    }
  }

  private republishReleasedAgent(state: RoundBoardState, agentId: AgentId): void {
    const address = state.addressByAgentId.get(agentId);
    const entry = state.publishedByAgentId.get(agentId);
    const terminal = address !== undefined ? state.terminalsByAddress.get(address) : undefined;
    if (address === undefined || entry === undefined || terminal === undefined || terminal.state !== "live") return;
    const statusState = terminal.status?.state;
    if (statusState !== "done" && statusState !== "idle") return;
    if (state.options === undefined || state.lineage === undefined) return;
    const machineInfo = state.machines.resolveForAddress(address);
    if (machineInfo === null) return;
    const outcome = projectLiveTerminal({
      terminal: state.lineage.withShownProjectName(terminal, entry.project),
      machineInfo,
      agentId,
      terminalId: entry.summary.terminalId,
      parentLabels: state.machines.extractParentLabels(terminal, machineInfo.machineCode),
      provider: entry.summary.provider,
      prevSummary: entry.summary,
      nowIso: state.now().toISOString(),
      project: entry.project,
      store: state.options.store,
      waitingForBackground: false,
      ...(state.options.homeDir !== undefined ? { homeDir: state.options.homeDir } : {}),
      ...(state.options.extraKnownCommands !== undefined ? { extraKnownCommands: state.options.extraKnownCommands } : {}),
    });
    if (outcome.action !== "publish") return;
    const convSeq = state.conversationSeqByAgentId.get(agentId);
    const withConv = convSeq !== undefined ? { ...outcome.summary, conversationSeq: convSeq } : outcome.summary;
    const decorated = decorateAgentForPublish(state, withConv, outcome.activity, convSeq);
    if (decorated.status === entry.summary.status && decorated.waitingKind === entry.summary.waitingKind) return;
    state.publishedByAgentId.set(agentId, { summary: decorated, project: outcome.project });
    state.activitiesByAgentId.set(agentId, outcome.activity);
    state.throttler?.cancel(agentId);
    state.eventBus.publishDurable(
      { kind: "agent_upserted", serverTime: state.now().toISOString(), project: outcome.project, agent: decorated },
      outcome.activity,
    );
    for (const listener of state.lifecycleListeners ?? []) {
      listener({
        kind: "updated",
        agentId: decorated.id,
        status: decorated.status,
        statusSince: decorated.statusSince,
        turnSeq: decorated.turnSeq,
      });
    }
  }
}
