/**
 * What the board shows from the watchdog's judgements. The board judges nothing itself: it keeps the
 * latest round and shows each judgement only while what it was made from still holds.
 */
import type { AgentAnomaly, AgentSummary, AgentWaitingOn, TerminalId } from "@orca-board/contract";
import { isKnownExternalWait } from "./agent-waiting-on.ts";
import type { WatchdogBackgroundHold, WatchdogJudgement } from "./watchdog-engine.ts";

interface StallVerdict {
  readonly terminalId: TerminalId;
  /** The last activity and external wait the judgement was made from. */
  readonly lastActivityAtMs: number | null;
  readonly externalWait: boolean;
  readonly reasonKind: WatchdogJudgement["reasonKind"];
  readonly confirmNextRound: boolean;
  readonly eventKey: string | null;
  readonly backgroundHold: WatchdogBackgroundHold | null;
  /** Background work of its own, on record or on its screen, silent or not; null when that cannot be told. */
  readonly hasOwnBackground: boolean | null;
}

export interface StallRound {
  readonly stallMinutes: number;
  readonly verdicts: readonly StallVerdict[];
}

export interface JudgedMarks {
  readonly anomaly: AgentAnomaly | null;
  readonly waitingOn: AgentWaitingOn | null;
  /** The judgement in force found nothing wrong and could tell there is no background work of its own, so an idle one may be up for pickup. */
  readonly nothingPending: boolean;
}

const NO_MARKS: JudgedMarks = { anomaly: null, waitingOn: null, nothingPending: false };

interface KeptVerdict extends StallVerdict {
  /** False while a judgement that needs a second look has only had one. */
  readonly confirmed: boolean;
}

function anomalyOf(verdict: KeptVerdict, agent: AgentSummary, lastActivityAt: string): AgentAnomaly | null {
  if (!verdict.confirmed) return null;
  switch (verdict.reasonKind) {
    case "silent_timeout":
    case "lost_background_wait":
      return { kind: "stalled", since: lastActivityAt };
    case "quota_prompt":
      return { kind: "quota_exhausted", since: agent.statusSince };
    case "approval_prompt":
    case "trust_prompt":
      return { kind: "approval_stuck", since: agent.statusSince };
    // The row already says so by its status.
    case "terminal_error":
    case "unexpected_exit":
    case null:
      return null;
  }
}

export class BoardStallJudgements {
  private kept: ReadonlyMap<TerminalId, KeptVerdict> = new Map();
  private limit: number;

  constructor(stallMinutes: number) {
    this.limit = stallMinutes;
  }

  /** As configured when the latest round was judged. */
  get stallMinutes(): number {
    return this.limit;
  }

  apply(round: StallRound): void {
    this.limit = round.stallMinutes;
    this.kept = new Map(round.verdicts.map((verdict) => {
      const confirmed = !verdict.confirmNextRound || this.kept.get(verdict.terminalId)?.eventKey === verdict.eventKey;
      return [verdict.terminalId, { ...verdict, confirmed }];
    }));
  }

  /** New activity or a new external wait voids the judgement until the next round. */
  marksFor(agent: AgentSummary, lastActivityAt: string, waitingOn: AgentWaitingOn | null): JudgedMarks {
    const verdict = this.kept.get(agent.terminalId);
    if (verdict === undefined) return NO_MARKS;
    if (verdict.lastActivityAtMs !== Date.parse(lastActivityAt) || verdict.externalWait !== isKnownExternalWait(waitingOn)) {
      return NO_MARKS;
    }
    const hold = verdict.backgroundHold;
    return {
      anomaly: anomalyOf(verdict, agent, lastActivityAt),
      waitingOn: hold === null ? null : { kind: "own_background", since: lastActivityAt, names: [...hold.names], count: hold.count },
      nothingPending: verdict.reasonKind === null && hold === null && verdict.hasOwnBackground === false,
    };
  }
}
