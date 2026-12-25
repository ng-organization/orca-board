import type { AgentId } from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { listActiveBackgroundRecords } from "./watchdog-wait-commands.ts";

interface StopSnapshot {
  readonly turn: number;
  readonly activeIds: ReadonlySet<string>;
  readonly waiting: boolean;
}

interface AgentBackgroundHistory {
  lastStop: StopSnapshot | null;
  activeSinceLastStop: Set<string>;
  endedSinceLastStop: boolean;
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

/**
 * In-memory per-agent tracker deciding whether active background records still count as
 * "waiting" when the terminal stops (`done` or `idle`), so long-lived dev servers do not
 * keep the board stuck on `working` forever.
 *
 * Only affects board status and notifications; reclamation uses `listActiveBackgroundRecords` directly.
 */
export class BackgroundWaitTracker {
  private readonly historyByAgent = new Map<AgentId, AgentBackgroundHistory>();

  /** Records a live terminal update and returns whether active records count as waiting at a stop. */
  evaluate(agentId: AgentId, terminal: Pick<HerdrTerminal, "status" | "records" | "turn">): boolean {
    const activeIds = new Set(listActiveBackgroundRecords(terminal.records).map(([id]) => id));
    const history = this.getOrCreate(agentId);

    if (!isRestingState(terminal.status?.state)) {
      this.observeActivePhase(history, activeIds);
      return activeIds.size > 0;
    }

    if (activeIds.size === 0) {
      history.lastStop = { turn: terminal.turn, activeIds, waiting: false };
      history.activeSinceLastStop = new Set();
      history.endedSinceLastStop = false;
      return false;
    }

    const prev = history.lastStop;
    if (prev === null) {
      // Service just started or no prior stop history: treat active records as waiting.
      history.lastStop = { turn: terminal.turn, activeIds, waiting: true };
      history.activeSinceLastStop = new Set();
      history.endedSinceLastStop = false;
      return true;
    }

    const hasNew = hasAnyNew(activeIds, prev.activeIds);
    const hasEnded =
      history.endedSinceLastStop ||
      hasAnyMissing(prev.activeIds, activeIds) ||
      hasAnyMissing(history.activeSinceLastStop, activeIds);

    if (terminal.turn === prev.turn && !hasNew && !hasEnded) {
      return prev.waiting;
    }

    const waiting = hasNew || hasEnded;
    history.lastStop = { turn: terminal.turn, activeIds, waiting };
    history.activeSinceLastStop = new Set();
    history.endedSinceLastStop = false;
    return waiting;
  }

  delete(agentId: AgentId): void {
    this.historyByAgent.delete(agentId);
  }

  private getOrCreate(agentId: AgentId): AgentBackgroundHistory {
    const existing = this.historyByAgent.get(agentId);
    if (existing !== undefined) return existing;
    const created: AgentBackgroundHistory = {
      lastStop: null,
      activeSinceLastStop: new Set(),
      endedSinceLastStop: false,
    };
    this.historyByAgent.set(agentId, created);
    return created;
  }

  private observeActivePhase(history: AgentBackgroundHistory, activeIds: ReadonlySet<string>): void {
    if (
      (history.lastStop !== null && hasAnyMissing(history.lastStop.activeIds, activeIds)) ||
      hasAnyMissing(history.activeSinceLastStop, activeIds)
    ) {
      history.endedSinceLastStop = true;
    }
    for (const id of activeIds) {
      history.activeSinceLastStop.add(id);
    }
  }
}
