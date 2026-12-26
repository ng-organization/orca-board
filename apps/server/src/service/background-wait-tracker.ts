import type { AgentId } from "@orca-board/contract";
import type { ClaudeTurnStarterObservation } from "../adapters/claude-turn-starter.ts";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { listActiveBackgroundRecords } from "./watchdog-wait-commands.ts";

interface StarterPosition {
  readonly inode: string;
  readonly byteOffset: number;
}

interface AgentBackgroundHistory {
  lastStopActiveIds: ReadonlySet<string> | null;
  lastStopWaiting: boolean;
  workedSinceLastStop: boolean;
  endedSinceLastStop: boolean;
  seenActiveIdsSinceLastStop: Set<string>;
  consumedStarter: StarterPosition | null;
  pendingHumanCheck: boolean;
}

function posOf(obs: ClaudeTurnStarterObservation): StarterPosition {
  return { inode: obs.inode, byteOffset: obs.byteOffset };
}

function isNewStarter(
  obs: ClaudeTurnStarterObservation | null | undefined,
  consumed: StarterPosition | null,
): obs is ClaudeTurnStarterObservation {
  if (obs === null || obs === undefined || consumed === null) return false;
  return obs.inode !== consumed.inode || obs.byteOffset > consumed.byteOffset;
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
    history.pendingHumanCheck = false;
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
 * 4. After genuine `working` with no record added or ended, the terminal is released.
 * 5. (#1998) After genuine `working` with a new or ended record, if the transcript shows a
 *    newer turn starter from a human (excluding `<task-notification>` and `<hc from=...>`),
 *    the stop is released so the owner sees `new_reply` and gets notified. Unknown or older
 *    turn starters keep the strict waiting rule.
 *
 * Only replaces the stop baseline on the first resting observation or on a real `working` ->
 * resting transition; repeated resting events (`done`/`idle`, delayed `turn`, returns from
 * `blocked`/`error`/`null`, or missed snapshots) only record into the ledger.
 * Only affects board status and alerts; reclamation uses `listActiveBackgroundRecords` directly.
 */
export class BackgroundWaitTracker {
  private readonly historyByAgent = new Map<AgentId, AgentBackgroundHistory>();

  /** Records a live terminal update and returns whether active records count as waiting at a stop. */
  evaluate(
    agentId: AgentId,
    terminal: Pick<HerdrTerminal, "status" | "records">,
    turnStarter?: ClaudeTurnStarterObservation | null,
  ): boolean {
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
      history.workedSinceLastStop = false;
      history.endedSinceLastStop = false;
      history.seenActiveIdsSinceLastStop.clear();
      history.pendingHumanCheck = false;
      if (turnStarter !== null && turnStarter !== undefined) {
        history.consumedStarter = posOf(turnStarter);
      }
      return false;
    }

    if (history.lastStopActiveIds === null) {
      // Service just started or no prior stop history: treat active records as waiting.
      history.lastStopActiveIds = activeIds;
      history.lastStopWaiting = true;
      history.workedSinceLastStop = false;
      history.endedSinceLastStop = false;
      history.seenActiveIdsSinceLastStop.clear();
      history.pendingHumanCheck = false;
      if (turnStarter !== null && turnStarter !== undefined) {
        history.consumedStarter = posOf(turnStarter);
      }
      return true;
    }

    const hasNew = hasAnyNew(activeIds, history.lastStopActiveIds);

    if (!history.workedSinceLastStop) {
      addAll(history.seenActiveIdsSinceLastStop, activeIds);
      if (hasNew || history.endedSinceLastStop) {
        history.lastStopWaiting = true;
        history.pendingHumanCheck = false;
        return true;
      }
      if (history.pendingHumanCheck && isNewStarter(turnStarter, history.consumedStarter)) {
        history.consumedStarter = posOf(turnStarter);
        history.pendingHumanCheck = false;
        const waiting = turnStarter.starter !== "human";
        history.lastStopWaiting = waiting;
        return waiting;
      }
      return history.lastStopWaiting;
    }

    const ended = history.endedSinceLastStop;
    history.lastStopActiveIds = activeIds;
    history.workedSinceLastStop = false;
    history.endedSinceLastStop = false;
    history.seenActiveIdsSinceLastStop.clear();

    if (!hasNew && !ended) {
      if (turnStarter !== null && turnStarter !== undefined) {
        history.consumedStarter = posOf(turnStarter);
      }
      history.pendingHumanCheck = false;
      history.lastStopWaiting = false;
      return false;
    }

    if (isNewStarter(turnStarter, history.consumedStarter)) {
      history.consumedStarter = posOf(turnStarter);
      history.pendingHumanCheck = false;
      const waiting = turnStarter.starter !== "human";
      history.lastStopWaiting = waiting;
      return waiting;
    }

    history.lastStopWaiting = true;
    history.pendingHumanCheck = turnStarter !== undefined;
    return true;
  }

  /** Seeds the baseline turn starter when the first async read lands while already resting. */
  observeStarter(agentId: AgentId, turnStarter: ClaudeTurnStarterObservation | null): void {
    if (turnStarter === null) return;
    const history = this.historyByAgent.get(agentId);
    if (
      history === undefined ||
      history.lastStopActiveIds === null ||
      history.workedSinceLastStop ||
      history.pendingHumanCheck ||
      history.consumedStarter !== null
    ) {
      return;
    }
    history.consumedStarter = posOf(turnStarter);
  }

  hasPendingHumanCheck(agentId: AgentId): boolean {
    return this.historyByAgent.get(agentId)?.pendingHumanCheck === true;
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
      workedSinceLastStop: false,
      endedSinceLastStop: false,
      seenActiveIdsSinceLastStop: new Set(),
      consumedStarter: null,
      pendingHumanCheck: false,
    };
    this.historyByAgent.set(agentId, created);
    return created;
  }
}
