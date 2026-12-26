import type { AgentId } from "@orca-board/contract";
import type { TurnStarter } from "../adapters/claude-turn-starter.ts";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { listActiveBackgroundRecords } from "./watchdog-wait-commands.ts";

interface AgentBackgroundHistory {
  lastStopActiveIds: ReadonlySet<string> | null;
  lastStopWaiting: boolean;
  releaseStopSeq: number | null;
  workedSinceLastStop: boolean;
  endedSinceLastStop: boolean;
  seenActiveIdsSinceLastStop: Set<string>;
}

function hasAnyNew(current: ReadonlySet<string>, previous: ReadonlySet<string>): boolean {
  for (const id of current) {
    if (!previous.has(id)) return true;
  }
  return false;
}

function hasAnyMissing(previous: ReadonlySet<string>, current: ReadonlySet<string>): boolean {
  for (const id of previous) {
    if (!current.has(id)) return true;
  }
  return false;
}

function isRestingState(state: string | undefined): boolean {
  return state === "done" || state === "idle";
}

function addAll(target: Set<string>, source: ReadonlySet<string>): void {
  for (const id of source) {
    target.add(id);
  }
}

function evaluateNonResting(
  history: AgentBackgroundHistory,
  activeIds: ReadonlySet<string>,
  state: string | undefined,
): boolean {
  if (state === "working") {
    history.workedSinceLastStop = true;
    history.releaseStopSeq = null;
  }
  addAll(history.seenActiveIdsSinceLastStop, activeIds);
  if (activeIds.size === 0) return false;
  if (state !== "error" && state !== "blocked") return true;
  if (history.lastStopActiveIds === null) return true;
  if (hasAnyNew(activeIds, history.lastStopActiveIds) || history.endedSinceLastStop) {
    return true;
  }
  return history.lastStopWaiting;
}

/**
 * In-memory per-agent tracker deciding whether active background records still count as
 * "waiting" when the terminal stops (`done` or `idle`), so long-lived dev servers do not
 * keep the board stuck on `working` forever.
 *
 * Rules:
 * 1. Only `working` counts as working (`blocked`, `error`, and `null` do not).
 * 2. Seeing a new record while resting counts as waiting.
 * 3. If any record ended since the last stop, remaining active records still count as waiting.
 * 4. Only after genuine `working` with no record added or ended is the terminal released.
 *
 * Only replaces the stop baseline on the first resting observation or on a real `working` ->
 * resting transition; repeated resting events (`done`/`idle`, delayed `turn`, returns from
 * `blocked`/`error`/`null`, or missed snapshots) only record into the ledger.
 * Only affects board status and alerts; reclamation uses `listActiveBackgroundRecords` directly.
 */
export class BackgroundWaitTracker {
  private readonly historyByAgent = new Map<AgentId, AgentBackgroundHistory>();
  private nextStopSeq = 1;

  /** Records a live terminal update and returns whether active records count as waiting at a stop. */
  evaluate(agentId: AgentId, terminal: Pick<HerdrTerminal, "status" | "records">): boolean {
    const activeIds = new Set(listActiveBackgroundRecords(terminal.records).map(([id]) => id));
    const history = this.getOrCreate(agentId);
    const state = terminal.status?.state;

    if (
      (history.lastStopActiveIds !== null && hasAnyMissing(history.lastStopActiveIds, activeIds)) ||
      hasAnyMissing(history.seenActiveIdsSinceLastStop, activeIds)
    ) {
      history.endedSinceLastStop = true;
    }

    if (!isRestingState(state)) {
      return evaluateNonResting(history, activeIds, state);
    }

    if (activeIds.size === 0) {
      history.lastStopActiveIds = activeIds;
      history.lastStopWaiting = false;
      history.releaseStopSeq = null;
      history.workedSinceLastStop = false;
      history.endedSinceLastStop = false;
      history.seenActiveIdsSinceLastStop.clear();
      return false;
    }

    if (history.lastStopActiveIds === null) {
      // Service just started or no prior stop history: treat active records as waiting.
      history.lastStopActiveIds = activeIds;
      history.lastStopWaiting = true;
      history.releaseStopSeq = null;
      history.workedSinceLastStop = false;
      history.endedSinceLastStop = false;
      history.seenActiveIdsSinceLastStop.clear();
      return true;
    }

    const hasNew = hasAnyNew(activeIds, history.lastStopActiveIds);

    if (!history.workedSinceLastStop) {
      addAll(history.seenActiveIdsSinceLastStop, activeIds);
      if (hasNew || history.endedSinceLastStop) {
        history.lastStopWaiting = true;
        history.releaseStopSeq = null;
        return true;
      }
      return history.lastStopWaiting;
    }

    const waiting = hasNew || history.endedSinceLastStop;
    history.lastStopActiveIds = activeIds;
    history.lastStopWaiting = waiting;
    history.releaseStopSeq = waiting ? this.nextStopSeq++ : null;
    history.workedSinceLastStop = false;
    history.endedSinceLastStop = false;
    history.seenActiveIdsSinceLastStop.clear();
    return waiting;
  }

  currentLocalTurnStarterStopSeq(agentId: AgentId): number | null {
    const history = this.historyByAgent.get(agentId);
    if (history === undefined || history.workedSinceLastStop) return null;
    return history.releaseStopSeq;
  }

  applyLocalTurnStarter(agentId: AgentId, stopSeq: number | null, starter: TurnStarter): boolean {
    if (stopSeq === null) return false;
    const history = this.historyByAgent.get(agentId);
    if (history === undefined || history.workedSinceLastStop || history.releaseStopSeq !== stopSeq) {
      return false;
    }
    if (starter === "unknown") return false;
    history.releaseStopSeq = null;
    if (starter !== "human") return false;
    history.lastStopWaiting = false;
    return true;
  }

  delete(agentId: AgentId): void {
    this.historyByAgent.delete(agentId);
  }

  prune(liveAgentIds: ReadonlySet<AgentId>): void {
    for (const agentId of this.historyByAgent.keys()) {
      if (!liveAgentIds.has(agentId)) {
        this.historyByAgent.delete(agentId);
      }
    }
  }

  private getOrCreate(agentId: AgentId): AgentBackgroundHistory {
    const existing = this.historyByAgent.get(agentId);
    if (existing !== undefined) return existing;
    const created: AgentBackgroundHistory = {
      lastStopActiveIds: null,
      lastStopWaiting: false,
      releaseStopSeq: null,
      workedSinceLastStop: false,
      endedSinceLastStop: false,
      seenActiveIdsSinceLastStop: new Set(),
    };
    this.historyByAgent.set(agentId, created);
    return created;
  }
}
