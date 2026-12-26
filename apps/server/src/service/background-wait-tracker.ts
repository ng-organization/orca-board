import type { AgentId } from "@orca-board/contract";
import type { ClaudeTurnStarterObservation } from "../adapters/claude-turn-starter.ts";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { listActiveBackgroundRecords } from "./watchdog-wait-commands.ts";

interface StarterPosition {
  readonly inode: string;
  readonly byteOffset: number;
}

interface HumanStarterPosition extends StarterPosition {
  readonly timestampMs: number | null;
}

interface AgentBackgroundHistory {
  lastStopActiveIds: ReadonlySet<string> | null;
  lastStopWaiting: boolean;
  workedSinceLastStop: boolean;
  endedSinceLastStop: boolean;
  seenActiveIdsSinceLastStop: Set<string>;
  consumedStarter: StarterPosition | null;
  pendingHumanCheck: boolean;
  sawEmptyTranscript: boolean;
  lastRestingAtMs: number | null;
}

function posOf(obs: ClaudeTurnStarterObservation): StarterPosition {
  return { inode: obs.inode, byteOffset: obs.byteOffset };
}

function isPosNewer(candidate: StarterPosition, consumed: StarterPosition): boolean {
  return candidate.inode !== consumed.inode || candidate.byteOffset > consumed.byteOffset;
}

function pickLaterPos(a: StarterPosition | null, b: StarterPosition | null): StarterPosition | null {
  if (a === null) return b;
  if (b === null) return a;
  if (a.inode !== b.inode) return a;
  return b.byteOffset > a.byteOffset ? b : a;
}

function extractAnsweredHuman(obs: ClaudeTurnStarterObservation): HumanStarterPosition | null {
  if (obs.answeredHumanByteOffset !== undefined) {
    if (obs.answeredHumanByteOffset === null) return null;
    return {
      inode: obs.inode,
      byteOffset: obs.answeredHumanByteOffset,
      timestampMs: obs.answeredHumanTimestampMs ?? null,
    };
  }
  return obs.starter === "human"
    ? { inode: obs.inode, byteOffset: obs.byteOffset, timestampMs: obs.timestampMs ?? null }
    : null;
}

function extractAnsweredNonHuman(obs: ClaudeTurnStarterObservation): StarterPosition | null {
  if (obs.answeredNonHumanByteOffset !== undefined) {
    return obs.answeredNonHumanByteOffset === null
      ? null
      : { inode: obs.inode, byteOffset: obs.answeredNonHumanByteOffset };
  }
  return obs.starter !== "human" ? posOf(obs) : null;
}

function extractAnyNonHuman(obs: ClaudeTurnStarterObservation): StarterPosition | null {
  if (obs.lastNonHumanByteOffset !== undefined) {
    return obs.lastNonHumanByteOffset === null
      ? null
      : { inode: obs.inode, byteOffset: obs.lastNonHumanByteOffset };
  }
  return obs.starter !== "human" ? posOf(obs) : null;
}

function safeAnsweredPosition(obs: ClaudeTurnStarterObservation): StarterPosition | null {
  return pickLaterPos(extractAnsweredHuman(obs), extractAnsweredNonHuman(obs));
}

function advanceConsumedTo(history: AgentBackgroundHistory, pos: StarterPosition): void {
  if (history.consumedStarter === null || isPosNewer(pos, history.consumedStarter)) {
    history.consumedStarter = { inode: pos.inode, byteOffset: pos.byteOffset };
    history.sawEmptyTranscript = false;
  }
}

function hasCandidateStarter(
  obs: ClaudeTurnStarterObservation | null | undefined,
  consumed: StarterPosition | null,
): obs is ClaudeTurnStarterObservation {
  if (obs === null || obs === undefined) return false;
  if (consumed === null) return true;
  const answeredHuman = extractAnsweredHuman(obs);
  if (answeredHuman !== null && isPosNewer(answeredHuman, consumed)) return true;
  const anyNonHuman = extractAnyNonHuman(obs);
  return anyNonHuman !== null && isPosNewer(anyNonHuman, consumed);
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

function recordConsumedStarter(
  history: AgentBackgroundHistory,
  turnStarter: ClaudeTurnStarterObservation | null | undefined,
): void {
  if (turnStarter === null || turnStarter === undefined) return;
  const safe = safeAnsweredPosition(turnStarter);
  if (safe !== null) advanceConsumedTo(history, safe);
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
  if (statusMs !== null && statusMs !== undefined) {
    history.lastRestingAtMs = statusMs;
  }
}

function resolveWithoutBaseline(
  history: AgentBackgroundHistory,
  turnStarter: ClaudeTurnStarterObservation,
  prevRestingAtMs: number | null,
): boolean {
  const answeredHuman = extractAnsweredHuman(turnStarter);
  const answeredNonHuman = extractAnsweredNonHuman(turnStarter);
  const anyNonHuman = extractAnyNonHuman(turnStarter);
  const humanIsAfterPrevStop =
    answeredHuman !== null &&
    (history.sawEmptyTranscript ||
      (answeredHuman.timestampMs !== null &&
        prevRestingAtMs !== null &&
        answeredHuman.timestampMs >= prevRestingAtMs));
  if (answeredHuman !== null && humanIsAfterPrevStop) {
    const target = pickLaterPos(answeredHuman, answeredNonHuman);
    if (target !== null) advanceConsumedTo(history, target);
    history.pendingHumanCheck = false;
    history.lastStopWaiting = false;
    return false;
  }
  const seed = pickLaterPos(anyNonHuman, answeredHuman);
  if (seed !== null) {
    advanceConsumedTo(history, seed);
    history.pendingHumanCheck = false;
    history.lastStopWaiting = true;
    return true;
  }
  history.lastStopWaiting = true;
  history.pendingHumanCheck = true;
  return true;
}

function resolveWaitingByTurnStarter(
  history: AgentBackgroundHistory,
  turnStarter: ClaudeTurnStarterObservation | null | undefined,
  prevRestingAtMs: number | null,
): boolean {
  if (turnStarter === null || turnStarter === undefined) {
    history.lastStopWaiting = true;
    history.pendingHumanCheck = turnStarter !== undefined;
    return true;
  }
  const consumed = history.consumedStarter;
  if (consumed === null) {
    return resolveWithoutBaseline(history, turnStarter, prevRestingAtMs);
  }
  const answeredHuman = extractAnsweredHuman(turnStarter);
  const answeredNonHuman = extractAnsweredNonHuman(turnStarter);
  if (answeredHuman !== null && isPosNewer(answeredHuman, consumed)) {
    const target = pickLaterPos(answeredHuman, answeredNonHuman);
    if (target !== null) advanceConsumedTo(history, target);
    history.pendingHumanCheck = false;
    history.lastStopWaiting = false;
    return false;
  }
  const anyNonHuman = extractAnyNonHuman(turnStarter);
  if (anyNonHuman !== null && isPosNewer(anyNonHuman, consumed)) {
    advanceConsumedTo(history, anyNonHuman);
    history.pendingHumanCheck = false;
    history.lastStopWaiting = true;
    return true;
  }
  history.lastStopWaiting = true;
  history.pendingHumanCheck = true;
  return true;
}

function evaluateResting(
  history: AgentBackgroundHistory,
  activeIds: ReadonlySet<string>,
  turnStarter: ClaudeTurnStarterObservation | null | undefined,
  statusMs: number | null | undefined,
): boolean {
  if (activeIds.size === 0) {
    resetStopLedger(history, activeIds, false, statusMs);
    recordConsumedStarter(history, turnStarter);
    return false;
  }
  if (history.lastStopActiveIds === null) {
    // Service just started or no prior stop history: treat active records as waiting.
    resetStopLedger(history, activeIds, true, statusMs);
    recordConsumedStarter(history, turnStarter);
    return true;
  }
  const prevRestingAtMs = history.lastRestingAtMs;
  const hasNew = hasAnyNew(activeIds, history.lastStopActiveIds);
  if (!history.workedSinceLastStop) {
    addAll(history.seenActiveIdsSinceLastStop, activeIds);
    if (hasNew || history.endedSinceLastStop) {
      history.lastStopWaiting = true;
      history.pendingHumanCheck = false;
      return true;
    }
    if (history.pendingHumanCheck && hasCandidateStarter(turnStarter, history.consumedStarter)) {
      return resolveWaitingByTurnStarter(history, turnStarter, prevRestingAtMs);
    }
    return history.lastStopWaiting;
  }
  const ended = history.endedSinceLastStop;
  resetStopLedger(history, activeIds, false, statusMs);
  if (!hasNew && !ended) {
    recordConsumedStarter(history, turnStarter);
    return false;
  }
  return resolveWaitingByTurnStarter(history, turnStarter, prevRestingAtMs);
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

    return evaluateResting(history, activeIds, turnStarter, terminal.status_ms);
  }

  /**
   * Advances the consumed baseline when an async read lands while already resting.
   * Only consumes starters already followed by an assistant reply so a brand-new
   * message typed before `working` fires is never swallowed.
   */
  observeStarter(agentId: AgentId, turnStarter: ClaudeTurnStarterObservation | null): void {
    if (turnStarter === null) return;
    const history = this.historyByAgent.get(agentId);
    if (
      history === undefined ||
      history.lastStopActiveIds === null ||
      history.workedSinceLastStop ||
      history.pendingHumanCheck
    ) {
      return;
    }
    const safe = safeAnsweredPosition(turnStarter);
    if (safe !== null) advanceConsumedTo(history, safe);
  }

  /** Marks that a read confirmed no transcript existed yet before the first turn. */
  observeNoTranscript(agentId: AgentId): void {
    const history = this.historyByAgent.get(agentId);
    if (history === undefined || history.consumedStarter !== null) return;
    history.sawEmptyTranscript = true;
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
      sawEmptyTranscript: false,
      lastRestingAtMs: null,
    };
    this.historyByAgent.set(agentId, created);
    return created;
  }
}
