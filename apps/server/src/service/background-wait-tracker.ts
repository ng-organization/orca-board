import type { AgentId } from "@orca-board/contract";
import type { ClaudeTurnStarterObservation } from "../adapters/claude-turn-starter.ts";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { listActiveBackgroundRecords } from "./watchdog-wait-commands.ts";

interface StopWindow {
  readonly prevStopAtMs: number;
  readonly stopAtMs: number;
  readonly stopReadSeq: number;
}

interface AgentBackgroundHistory {
  lastStopActiveIds: ReadonlySet<string> | null;
  lastStopWaiting: boolean;
  workedSinceLastStop: boolean;
  endedSinceLastStop: boolean;
  seenActiveIdsSinceLastStop: Set<string>;
  pendingHumanCheck: boolean;
  pendingStopWindow: StopWindow | null;
  lastRestingAtMs: number | null;
}

function hasHumanInWindow(
  humanTimestampsMs: readonly number[],
  window: Pick<StopWindow, "prevStopAtMs" | "stopAtMs">,
): boolean {
  return humanTimestampsMs.some(
    (ts) => ts > window.prevStopAtMs && ts <= window.stopAtMs,
  );
}

function resolveByTimeWindow(
  history: AgentBackgroundHistory,
  turnStarter: ClaudeTurnStarterObservation,
  window: StopWindow,
): boolean {
  const timestamps = turnStarter.humanTimestampsMs ?? [];
  if (hasHumanInWindow(timestamps, window)) {
    history.pendingStopWindow = null;
    history.pendingHumanCheck = false;
    history.lastStopWaiting = false;
    return false;
  }
  const isFreshRead = turnStarter.readSeq === undefined || turnStarter.readSeq > window.stopReadSeq;
  const isAuthoritativeNo = turnStarter.scanComplete !== false && isFreshRead;
  history.lastStopWaiting = true;
  if (isAuthoritativeNo) {
    history.pendingStopWindow = null;
    history.pendingHumanCheck = false;
  } else {
    history.pendingStopWindow = window;
    history.pendingHumanCheck = true;
  }
  return true;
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

function resetStopLedger(
  history: AgentBackgroundHistory,
  activeIds: ReadonlySet<string>,
  waiting: boolean,
  statusMs: number | null | undefined,
): void {
  history.lastStopActiveIds = activeIds;
  history.lastStopWaiting = waiting;
  history.workedSinceLastStop = false;
  history.endedSinceLastStop = false;
  history.seenActiveIdsSinceLastStop.clear();
  history.pendingHumanCheck = false;
  history.pendingStopWindow = null;
  if (statusMs !== null && statusMs !== undefined) {
    history.lastRestingAtMs = statusMs;
  }
}

function resolveWaitingByTurnStarter(
  history: AgentBackgroundHistory,
  turnStarter: ClaudeTurnStarterObservation | null | undefined,
  prevRestingAtMs: number | null,
  stopAtMs: number | null,
  currentReadSeq: number,
): boolean {
  if (turnStarter === undefined || prevRestingAtMs === null || stopAtMs === null) {
    history.lastStopWaiting = true;
    history.pendingHumanCheck = false;
    history.pendingStopWindow = null;
    return true;
  }
  const window: StopWindow = { prevStopAtMs: prevRestingAtMs, stopAtMs, stopReadSeq: currentReadSeq };
  if (turnStarter === null) {
    history.lastStopWaiting = true;
    history.pendingHumanCheck = true;
    history.pendingStopWindow = window;
    return true;
  }
  return resolveByTimeWindow(history, turnStarter, window);
}

function evaluateResting(
  history: AgentBackgroundHistory,
  activeIds: ReadonlySet<string>,
  turnStarter: ClaudeTurnStarterObservation | null | undefined,
  statusMs: number | null | undefined,
  currentReadSeq: number,
): boolean {
  if (activeIds.size === 0) {
    resetStopLedger(history, activeIds, false, statusMs);
    return false;
  }
  if (history.lastStopActiveIds === null) {
    resetStopLedger(history, activeIds, true, statusMs);
    return true;
  }
  const prevRestingAtMs = history.lastRestingAtMs;
  const hasNew = hasAnyNew(activeIds, history.lastStopActiveIds);
  if (!history.workedSinceLastStop) {
    addAll(history.seenActiveIdsSinceLastStop, activeIds);
    if (hasNew || history.endedSinceLastStop) {
      history.lastStopWaiting = true;
      history.pendingHumanCheck = false;
      history.pendingStopWindow = null;
      return true;
    }
    if (
      history.pendingHumanCheck &&
      history.pendingStopWindow !== null &&
      turnStarter !== null &&
      turnStarter !== undefined
    ) {
      return resolveByTimeWindow(history, turnStarter, history.pendingStopWindow);
    }
    return history.lastStopWaiting;
  }
  const ended = history.endedSinceLastStop;
  resetStopLedger(history, activeIds, false, statusMs);
  if (!hasNew && !ended) {
    return false;
  }
  return resolveWaitingByTurnStarter(
    history,
    turnStarter,
    prevRestingAtMs,
    statusMs ?? null,
    currentReadSeq,
  );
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
 * 5. (#1998) After genuine `working` with a new or ended record, if the transcript shows an
 *    answered human turn starter newer than the last consumed position (excluding
 *    `<task-notification>` and `<hc from=...>`), the stop is released even if a background
 *    notification arrived mid-turn. Unknown or unanswered turn starters keep the strict rule;
 *    missing initial baselines are always seeded on the first recovered observation so an
 *    agent never locks permanently in `working`.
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
    terminal: Pick<HerdrTerminal, "status" | "records" | "status_ms">,
    turnStarter?: ClaudeTurnStarterObservation | null,
    currentReadSeq = 0,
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

    return evaluateResting(history, activeIds, turnStarter, terminal.status_ms, currentReadSeq);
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
      pendingHumanCheck: false,
      pendingStopWindow: null,
      lastRestingAtMs: null,
    };
    this.historyByAgent.set(agentId, created);
    return created;
  }
}
