import {
  MAX_WAITING_CHILDREN_NAMES,
  type AgentAnomaly,
  type AgentId,
  type AgentSummary,
  type AgentWaitingOn,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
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
import { normalizeLeadRef } from "./work-group-supervisor-quota.ts";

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

function minIso(candidates: readonly string[]): string | null {
  let best: string | null = null;
  let bestMs = Number.POSITIVE_INFINITY;
  for (const raw of candidates) {
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms)) continue;
    if (best === null || ms < bestMs) {
      best = raw;
      bestMs = ms;
    }
  }
  return best;
}

interface RosterIndex {
  readonly rosterByGroupId: Map<string, WorkGroupRosterDoc>;
  readonly leadGroupsByRef: Map<string, Set<string>>;
  readonly memberGroupsByRef: Map<string, Set<string>>;
}

function addRefGroup(map: Map<string, Set<string>>, ref: string, groupId: string): void {
  for (const key of [ref, normalizeLeadRef(ref), `m1:${normalizeLeadRef(ref)}`]) {
    let set = map.get(key);
    if (set === undefined) {
      set = new Set<string>();
      map.set(key, set);
    }
    set.add(groupId);
  }
}

function buildRosterIndex(rosters: readonly WorkGroupRosterDoc[]): RosterIndex {
  const rosterByGroupId = new Map<string, WorkGroupRosterDoc>();
  const leadGroupsByRef = new Map<string, Set<string>>();
  const memberGroupsByRef = new Map<string, Set<string>>();
  for (const roster of rosters) {
    rosterByGroupId.set(roster.groupId, roster);
    addRefGroup(leadGroupsByRef, roster.leadTerminalId, roster.groupId);
    for (const member of roster.members) {
      addRefGroup(memberGroupsByRef, member.terminalId, roster.groupId);
      addRefGroup(memberGroupsByRef, member.address, roster.groupId);
    }
  }
  return { rosterByGroupId, leadGroupsByRef, memberGroupsByRef };
}

function isLeadRoleLabel(terminal: HerdrTerminal | undefined): boolean {
  const role = terminal?.labels["orca.role"] ?? terminal?.labels["role"];
  return role === "lead";
}

function collectRefMatches(map: ReadonlyMap<string, Set<string>>, ref: string): readonly string[] {
  const out = new Set<string>();
  for (const key of [ref, normalizeLeadRef(ref)]) {
    const matched = map.get(key);
    if (matched !== undefined) for (const gid of matched) out.add(gid);
  }
  return [...out];
}

function groupHoldsGeminiSlot(
  roster: WorkGroupRosterDoc | undefined,
  leadTerminalId: string,
  holders: ReadonlySet<string>,
): boolean {
  if (holders.size === 0) return false;
  if (holders.has(leadTerminalId) || holders.has(normalizeLeadRef(leadTerminalId))) return true;
  if (roster === undefined) return false;
  if (holders.has(roster.leadTerminalId) || holders.has(normalizeLeadRef(roster.leadTerminalId))) return true;
  return roster.members.some(
    (m) =>
      holders.has(m.terminalId) ||
      holders.has(normalizeLeadRef(m.terminalId)) ||
      holders.has(m.address) ||
      holders.has(normalizeLeadRef(m.address)),
  );
}

function leadGroupsForAgent(
  agent: AgentSummary,
  terminal: HerdrTerminal | undefined,
  index: RosterIndex,
): readonly string[] {
  const groups = new Set<string>(collectRefMatches(index.leadGroupsByRef, agent.terminalId));
  const labelGroup = terminal?.labels["group"] ?? agent.groupLabel;
  if (labelGroup !== null && isLeadRoleLabel(terminal)) {
    groups.add(labelGroup);
  }
  return [...groups];
}

function selectActiveMergeWaitingOn(
  leadGroups: readonly string[],
  activeMergeTasks: readonly ActiveMergeTaskSummary[],
): AgentWaitingOn | null {
  if (leadGroups.length === 0 || activeMergeTasks.length === 0) return null;
  const groupSet = new Set(leadGroups);
  let best: ActiveMergeTaskSummary | null = null;
  for (const task of activeMergeTasks) {
    if (!groupSet.has(task.groupId)) continue;
    if (
      best === null ||
      task.enqueuedAt < best.enqueuedAt ||
      (task.enqueuedAt === best.enqueuedAt && task.prNumber < best.prNumber)
    ) {
      best = task;
    }
  }
  if (best === null) return null;
  return { kind: "merge_queue", prNumber: best.prNumber, position: best.position, since: best.enqueuedAt };
}

function isMemberOfAnyGroup(
  candidate: AgentSummary,
  leadGroups: readonly string[],
  index: RosterIndex,
): boolean {
  if (leadGroups.length === 0) return false;
  const groupSet = new Set(leadGroups);
  if (candidate.groupLabel !== null && groupSet.has(candidate.groupLabel)) return true;
  return collectRefMatches(index.memberGroupsByRef, candidate.terminalId).some((gid) =>
    groupSet.has(gid),
  );
}

function computeChildrenWaitingOn(params: {
  readonly agent: AgentSummary;
  readonly leadGroups: readonly string[];
  readonly allAgents: readonly AgentSummary[];
  readonly index: RosterIndex;
  readonly holdsGeminiSlot: boolean;
}): AgentWaitingOn | null {
  const active: AgentSummary[] = [];
  const seen = new Set<string>();
  for (const other of params.allAgents) {
    if (other.terminalId === params.agent.terminalId || seen.has(other.terminalId)) continue;
    if (other.status !== "working" && other.status !== "waiting") continue;
    const isDirectChild = other.parentTerminalId === params.agent.terminalId;
    if (!isDirectChild && !isMemberOfAnyGroup(other, params.leadGroups, params.index)) continue;
    seen.add(other.terminalId);
    active.push(other);
  }
  if (active.length > 0) {
    active.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1));
    return {
      kind: "children",
      count: active.length,
      names: active.slice(0, MAX_WAITING_CHILDREN_NAMES).map((a) => a.name),
      since: minIso(active.map((a) => a.statusSince)) ?? params.agent.statusSince,
    };
  }
  if (params.holdsGeminiSlot) {
    return { kind: "children", count: 1, names: ["gemini"], since: params.agent.statusSince };
  }
  return null;
}

function computeAgentAnomaly(params: {
  readonly agent: AgentSummary;
  readonly terminal: HerdrTerminal | undefined;
  readonly waitingOn: AgentWaitingOn | null;
  readonly lastActivityAt: string;
  readonly stallMinutes: number;
  readonly nowMs: number;
  readonly isActiveGroupMember: boolean;
  readonly holdsGeminiSlot: boolean;
}): AgentAnomaly | null {
  const { agent, terminal, waitingOn } = params;
  if (agent.status === "error" || agent.status === "waiting" || agent.status === "idle") {
    const rawMsg = terminal?.status?.msg ?? agent.activity ?? "";
    if (rawMsg.length > 0 && !isStoppedByAccountSwitch(rawMsg) && matchQuotaErrorText(rawMsg) !== null) {
      return { kind: "quota_exhausted", since: agent.statusSince };
    }
  }
  if (agent.status === "waiting" && (agent.waitingKind === "approval" || agent.waitingKind === "login")) {
    return { kind: "approval_stuck", since: agent.statusSince };
  }
  if (waitingOn?.kind === "merge_queue" || waitingOn?.kind === "children") return null;
  const thresholdMs = params.stallMinutes * MS_PER_MINUTE;
  const lastMs = Date.parse(params.lastActivityAt);
  if (!Number.isFinite(lastMs) || params.nowMs - lastMs < thresholdMs) return null;
  if (agent.status === "working") return { kind: "stalled", since: params.lastActivityAt };
  if (agent.status === "idle" && params.isActiveGroupMember && !params.holdsGeminiSlot) {
    return { kind: "done_idle", since: params.lastActivityAt };
  }
  return null;
}

export function decorateAgentsWithActivityAndAnomaly(params: {
  readonly agents: readonly AgentSummary[];
  readonly activityTracker: BoardActivityTracker;
  readonly addressByAgentId: ReadonlyMap<AgentId, string>;
  readonly terminalsByAddress: ReadonlyMap<string, HerdrTerminal>;
  readonly activeMergeTasks: readonly ActiveMergeTaskSummary[];
  readonly workGroupContext: WorkGroupBoardContext;
  readonly stallMinutes: number;
  readonly nowMs: number;
}): AgentSummary[] {
  const index = buildRosterIndex(params.workGroupContext.rosters);
  const completed = params.workGroupContext.completedGroupIds;
  return params.agents.map((agent) => {
    const addr = params.addressByAgentId.get(agent.id);
    const terminal = addr !== undefined ? params.terminalsByAddress.get(addr) : undefined;
    const lastActivityAt = params.activityTracker.getLastActivityAt(agent.id) ?? agent.statusSince;
    const leadGroups = leadGroupsForAgent(agent, terminal, index);
    const memberGroups = collectRefMatches(index.memberGroupsByRef, agent.terminalId);
    const allGroups = [...new Set([...leadGroups, ...memberGroups])];
    const isActiveGroupMember = allGroups.some((gid) => completed?.has(gid) !== true);
    const groupHasGemini = (gid: string) =>
      groupHoldsGeminiSlot(index.rosterByGroupId.get(gid), agent.terminalId, params.workGroupContext.geminiSlotHolders);
    const leadHoldsGemini = leadGroups.some(groupHasGemini);
    const holdsGeminiSlot = leadHoldsGemini || memberGroups.some(groupHasGemini);
    const waitingOn: AgentWaitingOn | null =
      agent.status === "waiting"
        ? { kind: "owner", since: agent.statusSince }
        : (selectActiveMergeWaitingOn(leadGroups, params.activeMergeTasks) ??
          computeChildrenWaitingOn({ agent, leadGroups, allAgents: params.agents, index, holdsGeminiSlot: leadHoldsGemini }));
    const anomaly = computeAgentAnomaly({
      agent, terminal, waitingOn, lastActivityAt,
      stallMinutes: params.stallMinutes, nowMs: params.nowMs, isActiveGroupMember, holdsGeminiSlot,
    });
    return { ...agent, lastActivityAt, waitingOn, anomaly: params.activityTracker.withholdUnreadStall(agent.id, anomaly) };
  });
}
