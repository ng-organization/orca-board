import { LOCAL_MACHINE_CODE, type AgentId, type MachineCode } from "@orca-board/contract";
import type { ClaudeTurnStarterObservation } from "../adapters/claude-turn-starter.ts";
import type { LocatedSession } from "../adapters/conversation-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { isRemoteReadTimeout } from "../adapters/remote-file-tail-batch.ts";
import { emitLiveDiff, snapshotBoardLiveFields, type BoardActivityEventState } from "./board-activity-events.ts";
import type { BoardActivityTracker, ConversationTimes } from "./board-activity-tracker.ts";
import {
  BoardConversationActivityProbe, describeReadFailure, type BoardConversationActivityProbeOptions,
  type ConversationActivityReading, type RemoteActivityItem,
} from "./board-conversation-activity.ts";
import type { MachineRegistry } from "./board-machine-registry.ts";
import type { ConversationActivityTarget } from "./conversation-session-finder.ts";

const LOCAL_READ_CONCURRENCY = 8;
/** After this many failed rounds in a row the file counts as unreadable, not as "not read yet". */
const FAILED_READS_BEFORE_UNREADABLE = 3;

export type KnownConversationActivityFn = (target: ConversationActivityTarget) => string | null;

type RoundBoardState = BoardActivityEventState & { readonly machines: MachineRegistry };

/** One agent's reads. A removed agent drops its entry, which voids reads still under way. */
interface AgentReads {
  /** Without the store's time: this goes in with every terminal listing as activity really seen. */
  lastActivityAt: string | null;
  isClaude: boolean;
  lastTurnStarter: ClaudeTurnStarterObservation | null | undefined;
  failedInARow: number;
  /** Which lookup this was, counting up; 0 when never looked up. */
  lookedUpAs: number;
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
  private readonly onTurnStarter:
    | ((agentId: AgentId, turnStarter: ClaudeTurnStarterObservation | null, noTranscript?: boolean) => void)
    | undefined;
  private readonly readsByAgent = new Map<AgentId, AgentReads>();
  private readonly busyLanes = new Set<string>();
  private readonly rerunLanes = new Map<string, () => Promise<void>>();
  private lookupCount = 0;
  private nextReadSeq = 0;
  private stopped = false;

  constructor(
    options: BoardConversationActivityProbeOptions,
    tracker: BoardActivityTracker,
    onTurnStarter?: (agentId: AgentId, turnStarter: ClaudeTurnStarterObservation | null, noTranscript?: boolean) => void,
  ) {
    this.files = new BoardConversationActivityProbe(options);
    this.tracker = tracker;
    this.logger = options.logger;
    this.onTurnStarter = onTurnStarter;
  }

  /** What the last read found, at once; an agent never read before starts waiting for one. */
  probe(target: ConversationActivityTarget): string | null {
    const { lastActivityAt } = this.readsOf(target);
    // The terminal may have switched to a program without readable conversations.
    if (!this.files.sessions.canRead(target)) this.tracker.settleFirstRead(target.agentId);
    return lastActivityAt;
  }

  /** Last Claude turn starter observed without blocking; undefined for non-Claude, null when unread. */
  peekTurnStarter(agentId: AgentId): ClaudeTurnStarterObservation | null | undefined {
    const reads = this.readsByAgent.get(agentId);
    if (reads === undefined || !reads.isClaude) return undefined;
    return reads.lastTurnStarter ?? null;
  }

  /** Monotonic ID of the latest transcript read started so far. */
  peekReadSeq(): number {
    return this.nextReadSeq;
  }

  delete(agentId: AgentId): void {
    this.readsByAgent.delete(agentId);
    this.files.delete(agentId);
  }

  /** Reads under way are not waited for; whatever they bring back is dropped. */
  stop(): void {
    this.stopped = true;
    this.rerunLanes.clear();
    this.readsByAgent.clear();
    this.files.clear();
  }

  /** Starts the lane unless its last round is still under way; optionally queues one rerun. */
  private runLane(lane: string, work: () => Promise<void>, requeueIfBusy = false): boolean {
    if (this.busyLanes.has(lane)) {
      if (requeueIfBusy && !this.stopped) this.rerunLanes.set(lane, work);
      return false;
    }
    this.busyLanes.add(lane);
    work()
      .catch((err: unknown) => {
        this.logger.debug("board_conversation_round_failed", { reason: describeReadFailure(err) });
      })
      .finally(() => {
        this.busyLanes.delete(lane);
        const queued = this.rerunLanes.get(lane);
        if (queued !== undefined && !this.stopped) {
          this.rerunLanes.delete(lane);
          this.runLane(lane, queued);
        }
      });
    return true;
  }

  /** Starts a round, scheduling one follow-up if the lane is currently busy. */
  startRound(state: RoundBoardState, requeueIfBusy = false): void {
    if (this.stopped) return;
    for (const [machineCode, items] of this.collectItems(state)) {
      if (machineCode === LOCAL_MACHINE_CODE) {
        this.runLane("local", () => this.readLocalItems(state, items), requeueIfBusy);
        continue;
      }
      const info = items[0]?.target.machineInfo;
      if (info?.machineConnected !== true || info.hcMachineName === null) {
        const nowMs = state.now().getTime();
        this.applyReadings(state, items, items.map(({ target }) => this.files.readStored(target, nowMs)));
        continue;
      }
      this.startRemoteRound(state, { machineCode, machineName: info.hcMachineName }, items, requeueIfBusy);
    }
  }

  private readsOf(target: ConversationActivityTarget): AgentReads {
    const isClaude = target.provider === "claude_code";
    const existing = this.readsByAgent.get(target.agentId);
    if (existing !== undefined) {
      existing.isClaude = isClaude;
      return existing;
    }
    const created: AgentReads = {
      lastActivityAt: null,
      isClaude,
      lastTurnStarter: isClaude ? null : undefined,
      failedInARow: 0,
      lookedUpAs: 0,
      fallbackSession: null,
    };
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

  /** Reads one agent pool without holding up the board queue. */
  private async readLocalItems(state: RoundBoardState, items: readonly RoundItem[]): Promise<void> {
    const pending = [...items];
    const readNext = async (): Promise<void> => {
      for (let item = pending.shift(); item !== undefined && !this.stopped; item = pending.shift()) {
        const readSeq = ++this.nextReadSeq;
        const reading = await this.files.readLocal(item.target, () => state.now().getTime());
        this.applyReadings(state, [item], [reading], readSeq);
      }
    };
    await Promise.all(Array.from({ length: LOCAL_READ_CONCURRENCY }, readNext));
  }

  /**
   * One command reads all files already found. Agents without a file are looked up one by
   * one on a lane of their own, so at most one read and one lookup ever sit in the
   * per-machine queue that conversation pages share.
   */
  private startRemoteRound(
    state: RoundBoardState,
    machine: RemoteMachine,
    items: readonly RoundItem[],
    requeueIfBusy = false,
  ): void {
    const readable = this.withSessions(items);
    const readStarted =
      readable.length > 0 &&
      this.runLane(`${machine.machineCode}:read`, () => this.readRemote(state, machine, readable), requeueIfBusy);
    const unlocated = items.filter(({ target }) => this.files.sessions.peekSession(target) === null);
    if (unlocated.length === 0) return;
    this.runLane(`${machine.machineCode}:locate`, async () => {
      await this.locateRemote(state, unlocated);
      const found = this.withSessions(unlocated);
      if (readStarted || found.length === 0) return;
      this.runLane(`${machine.machineCode}:read`, () => this.readRemote(state, machine, found), requeueIfBusy);
    }, requeueIfBusy);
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
      const noTranscript = lookup.kind === "none" && item.target.provider === "claude_code";
      this.applyReadings(state, [item], [{
        kind: lookup.kind === "none" ? "read" : "failed",
        lastActivityAt: null,
        ...(noTranscript ? { noTranscript: true } : {}),
      }]);
    }
  }

  private async readRemote(
    state: RoundBoardState, machine: RemoteMachine, items: readonly (RoundItem & RemoteActivityItem)[],
  ): Promise<void> {
    const readSeq = ++this.nextReadSeq;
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
    this.applyReadings(state, items, readings, readSeq);
  }

  private isCurrent({ target, reads }: RoundItem): boolean {
    return !this.stopped && this.readsByAgent.get(target.agentId) === reads;
  }

  /** Synchronous on purpose. Takes back nothing but the time from the store; status and name are not touched. */
  private applyReadings(
    state: RoundBoardState,
    items: readonly RoundItem[],
    readings: readonly ConversationActivityReading[],
    readSeq?: number,
  ): void {
    const changes: { readonly agentId: AgentId; readonly times: ConversationTimes; readonly settles: boolean }[] = [];
    const starterUpdates: {
      readonly agentId: AgentId;
      readonly turnStarter: ClaudeTurnStarterObservation | null;
      readonly noTranscript: boolean;
    }[] = [];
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
      if (reading.kind === "read" && (reading.turnStarter !== undefined || reading.noTranscript === true)) {
        const stampedStarter =
          reading.turnStarter !== undefined && reading.turnStarter !== null && readSeq !== undefined
            ? { ...reading.turnStarter, readSeq }
            : reading.turnStarter;
        if (stampedStarter !== undefined) item.reads.lastTurnStarter = stampedStarter;
        starterUpdates.push({
          agentId,
          turnStarter: stampedStarter ?? null,
          noTranscript: reading.noTranscript === true,
        });
      }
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
    if (this.onTurnStarter !== undefined) {
      for (const { agentId, turnStarter, noTranscript } of starterUpdates) {
        this.onTurnStarter(agentId, turnStarter, noTranscript);
      }
    }
  }
}
