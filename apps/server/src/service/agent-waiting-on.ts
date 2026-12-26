import {
  MAX_WAITING_CHILDREN_NAMES,
  type AgentSummary,
  type AgentWaitingOn,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ActiveMergeTaskSummary, WorkGroupBoardContext } from "./board-activity-tracker.ts";
import { normalizeLeadRef } from "./work-group-supervisor-quota.ts";

/** The only agent fields the "what is it waiting on" computation reads; board and watchdog both feed it. */
export type WaitingOnAgent = Pick<
  AgentSummary,
  "id" | "terminalId" | "name" | "status" | "statusSince" | "parentTerminalId" | "groupLabel"
>;

interface ResolvedWaitingOn {
  readonly waitingOn: AgentWaitingOn | null;
  readonly isActiveGroupMember: boolean;
  readonly holdsGeminiSlot: boolean;
}

export type WaitingOnResolver = (agent: WaitingOnAgent, terminal: HerdrTerminal | undefined) => ResolvedWaitingOn;

/** Known external waits explain silence; waiting on the owner does not (that is a prompt, judged on its own). */
export function isKnownExternalWait(waitingOn: AgentWaitingOn | null): boolean {
  return waitingOn?.kind === "merge_queue" || waitingOn?.kind === "children";
}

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
  const norm = normalizeLeadRef(ref);
  const keys = norm.includes(":") || norm.includes("/") ? [ref, norm] : [ref, norm, `m1:${norm}`];
  for (const key of keys) {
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
  agent: WaitingOnAgent,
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
  candidate: WaitingOnAgent,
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
  readonly agent: WaitingOnAgent;
  readonly leadGroups: readonly string[];
  readonly allAgents: readonly WaitingOnAgent[];
  readonly index: RosterIndex;
  readonly holdsGeminiSlot: boolean;
}): AgentWaitingOn | null {
  const active: WaitingOnAgent[] = [];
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

/**
 * Single source of "what is this AI waiting on" (merge queue, active children, Gemini slot, owner),
 * shared by the board row decoration and the watchdog engine.
 */
export function createWaitingOnResolver(params: {
  readonly agents: readonly WaitingOnAgent[];
  readonly activeMergeTasks: readonly ActiveMergeTaskSummary[];
  readonly workGroupContext: WorkGroupBoardContext;
}): WaitingOnResolver {
  const index = buildRosterIndex(params.workGroupContext.rosters);
  const { completedGroupIds, geminiSlotHolders } = params.workGroupContext;
  return (agent, terminal) => {
    const leadGroups = leadGroupsForAgent(agent, terminal, index);
    const memberGroups = collectRefMatches(index.memberGroupsByRef, agent.terminalId);
    const allGroups = [...new Set([...leadGroups, ...memberGroups])];
    const isActiveGroupMember = allGroups.some((gid) => completedGroupIds?.has(gid) !== true);
    const groupHasGemini = (gid: string): boolean =>
      groupHoldsGeminiSlot(index.rosterByGroupId.get(gid), agent.terminalId, geminiSlotHolders);
    const leadHoldsGemini = leadGroups.some(groupHasGemini);
    const waitingOn: AgentWaitingOn | null =
      agent.status === "waiting"
        ? { kind: "owner", since: agent.statusSince }
        : (selectActiveMergeWaitingOn(leadGroups, params.activeMergeTasks) ??
          computeChildrenWaitingOn({ agent, leadGroups, allAgents: params.agents, index, holdsGeminiSlot: leadHoldsGemini }));
    return { waitingOn, isActiveGroupMember, holdsGeminiSlot: leadHoldsGemini || memberGroups.some(groupHasGemini) };
  };
}
