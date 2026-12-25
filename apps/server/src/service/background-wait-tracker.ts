import type { AgentId } from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { listActiveBackgroundRecords } from "./watchdog-wait-commands.ts";

interface AgentBackgroundHistory {
  lastStopActiveIds: ReadonlySet<string> | null;
  lastStopWaiting: boolean;
  inActivePhase: boolean;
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
 * Only updates the stop baseline on the first resting observation or on a real active -> resting
 * transition, so record removals and delayed `turn` events while resting cannot consume a round.
 * Only affects board status and alerts; reclamation uses `listActiveBackgroundRecords` directly.
 */
export class BackgroundWaitTracker {
  private readonly historyByAgent = new Map<AgentId, AgentBackgroundHistory>();

  /** Records a live terminal update and returns whether active records count as waiting at a stop. */
  evaluate(agentId: AgentId, terminal: Pick<HerdrTerminal, "status" | "records">): boolean {
    const activeIds = new Set(listActiveBackgroundRecords(terminal.records).map(([id]) => id));
    const history = this.getOrCreate(agentId);

    if (!isRestingState(terminal.status?.state)) {
      history.inActivePhase = true;
      return activeIds.size > 0;
    }

    if (activeIds.size === 0) {
      history.lastStopActiveIds = activeIds;
      history.lastStopWaiting = false;
      history.inActivePhase = false;
      return false;
    }

    if (history.lastStopActiveIds === null) {
      // Service just started or no prior stop history: treat active records as waiting.
      history.lastStopActiveIds = activeIds;
      history.lastStopWaiting = true;
      history.inActivePhase = false;
      return true;
    }

    if (!history.inActivePhase) {
      return history.lastStopWaiting;
    }

    const waiting =
      hasAnyNew(activeIds, history.lastStopActiveIds) ||
      hasAnyMissing(history.lastStopActiveIds, activeIds);
    history.lastStopActiveIds = activeIds;
    history.lastStopWaiting = waiting;
    history.inActivePhase = false;
    return waiting;
  }

  delete(agentId: AgentId): void {
    this.historyByAgent.delete(agentId);
  }

  private getOrCreate(agentId: AgentId): AgentBackgroundHistory {
    const existing = this.historyByAgent.get(agentId);
    if (existing !== undefined) return existing;
    const created: AgentBackgroundHistory = {
      lastStopActiveIds: null,
      lastStopWaiting: false,
      inActivePhase: false,
    };
    this.historyByAgent.set(agentId, created);
    return created;
  }
}
