import type {
  AgentAnomaly,
  AgentId,
  AgentSummary,
  AgentWaitingOn,
} from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { createWaitingOnResolver, isKnownExternalWait } from "./agent-waiting-on.ts";
import type { BoardStallJudgements, JudgedMarks } from "./board-stall-judgement.ts";
import {
  BoardActivityTracker,
  DEFAULT_STALL_MINUTES,
  EMPTY_WORK_GROUP_BOARD_CONTEXT,
  extractCompletedGroupIds,
  extractGeminiSlotHolders,
  type ActiveMergeTaskSummary,
  type WorkGroupBoardContext,
} from "./board-activity-tracker.ts";
import {
  isStoppedByAccountSwitch,
  matchQuotaErrorText,
} from "./work-group-supervisor-detectors.ts";

export {
  BoardActivityTracker,
  DEFAULT_STALL_MINUTES,
  EMPTY_WORK_GROUP_BOARD_CONTEXT,
  extractCompletedGroupIds,
  extractGeminiSlotHolders,
  type ActiveMergeTaskSummary,
  type WorkGroupBoardContext,
};

const MS_PER_MINUTE = 60_000;

/**
 * "Stalled" and prompt marks come only from the watchdog's judgements, and a prompt it read off the
 * screen wins over the program's own words, as it does in `watchdog.inspect`. What stays here are
 * those words, and "done_idle", which is not a kind of being stuck.
 */
function computeAgentAnomaly(params: {
  readonly agent: AgentSummary;
  readonly terminal: HerdrTerminal | undefined;
  readonly waitingOn: AgentWaitingOn | null;
  readonly lastActivityAt: string;
  readonly judged: JudgedMarks;
  readonly stallMinutes: number;
  readonly nowMs: number;
  readonly isActiveGroupMember: boolean;
  readonly holdsGeminiSlot: boolean;
}): AgentAnomaly | null {
  const { agent, terminal, waitingOn, judged } = params;
  if (judged.anomaly !== null && judged.anomaly.kind !== "stalled") return judged.anomaly;
  if (agent.status === "error" || agent.status === "waiting" || agent.status === "idle") {
    const rawMsg = terminal?.status?.msg ?? agent.activity ?? "";
    if (rawMsg.length > 0 && !isStoppedByAccountSwitch(rawMsg) && matchQuotaErrorText(rawMsg) !== null) {
      return { kind: "quota_exhausted", since: agent.statusSince };
    }
  }
  if (agent.status === "waiting" && (agent.waitingKind === "approval" || agent.waitingKind === "login")) {
    return { kind: "approval_stuck", since: agent.statusSince };
  }
  if (judged.anomaly !== null) return judged.anomaly;
  if (agent.status !== "idle" || !params.isActiveGroupMember || params.holdsGeminiSlot) return null;
  if (isKnownExternalWait(waitingOn) || !judged.nothingPending) return null;
  const lastMs = Date.parse(params.lastActivityAt);
  if (!Number.isFinite(lastMs) || params.nowMs - lastMs < params.stallMinutes * MS_PER_MINUTE) return null;
  return { kind: "done_idle", since: params.lastActivityAt };
}

export function decorateAgentsWithActivityAndAnomaly(params: {
  readonly agents: readonly AgentSummary[];
  readonly activityTracker: BoardActivityTracker;
  readonly addressByAgentId: ReadonlyMap<AgentId, string>;
  readonly terminalsByAddress: ReadonlyMap<string, HerdrTerminal>;
  readonly activeMergeTasks: readonly ActiveMergeTaskSummary[];
  readonly workGroupContext: WorkGroupBoardContext;
  readonly stallJudgements: BoardStallJudgements;
  readonly nowMs: number;
}): AgentSummary[] {
  const resolveWaitingOn = createWaitingOnResolver({
    agents: params.agents, activeMergeTasks: params.activeMergeTasks, workGroupContext: params.workGroupContext,
  });
  return params.agents.map((agent) => {
    const addr = params.addressByAgentId.get(agent.id);
    const terminal = addr !== undefined ? params.terminalsByAddress.get(addr) : undefined;
    const lastActivityAt = params.activityTracker.getLastActivityAt(agent.id) ?? agent.statusSince;
    const { waitingOn, isActiveGroupMember, holdsGeminiSlot } = resolveWaitingOn(agent, terminal);
    const judged = params.stallJudgements.marksFor(agent, lastActivityAt, waitingOn);
    const anomaly = computeAgentAnomaly({
      agent, terminal, waitingOn, lastActivityAt, judged, stallMinutes: params.stallJudgements.stallMinutes,
      nowMs: params.nowMs, isActiveGroupMember, holdsGeminiSlot,
    });
    return params.activityTracker.withholdUnread({
      ...agent, lastActivityAt, waitingOn: waitingOn ?? judged.waitingOn, anomaly,
    });
  });
}
