import type {
  AgentId,
  AgentSummary,
  OrcaSlotsDoc,
  WorkGroupInboxDoc,
  WorkGroupRosterDoc,
} from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { normalizeLeadRef } from "./work-group-supervisor-quota.ts";

export const DEFAULT_STALL_MINUTES = 20;
const GEMINI_APP_SCOPE_PATTERN = /^resource:[^:]+:gemini_app(?::|$)/u;

export interface ActiveMergeTaskSummary {
  readonly taskId: string;
  readonly groupId: string;
  readonly prNumber: number;
  readonly position: number | null;
  readonly enqueuedAt: string;
}

export interface WorkGroupBoardContext {
  readonly rosters: readonly WorkGroupRosterDoc[];
  readonly geminiSlotHolders: ReadonlySet<string>;
  readonly completedGroupIds?: ReadonlySet<string>;
}

export const EMPTY_WORK_GROUP_BOARD_CONTEXT: WorkGroupBoardContext = {
  rosters: [],
  geminiSlotHolders: new Set(),
};

interface AgentActivityTrackerEntry {
  readonly lastActivityAt: string;
  readonly status: AgentSummary["status"];
  readonly waitingKind: AgentSummary["waitingKind"];
  readonly activity: string | null;
  readonly turnSeq: number;
  readonly title: string;
  readonly foregroundKey: string;
  readonly conversationSeq: number | undefined;
}

/** What reading an agent's conversation says about when it last moved. */
export interface ConversationTimes {
  /** From the conversation itself; only ever moves the last activity forward. */
  readonly lastActivityAt: string | null;
  /** From the store, a stand-in until a timed record is read: null takes it back, undefined leaves it as it is. */
  readonly storedAt?: string | null | undefined;
}

function toIsoIfValid(ms: number | null | undefined): string | null {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

export function maxIso(candidates: readonly (string | null | undefined)[]): string | null {
  let best: string | null = null;
  let bestMs = Number.NEGATIVE_INFINITY;
  for (const raw of candidates) {
    if (raw === null || raw === undefined) continue;
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms)) continue;
    if (best === null || ms > bestMs) {
      best = raw;
      bestMs = ms;
    }
  }
  return best;
}

function foregroundKeyOf(terminal: HerdrTerminal | undefined): string {
  if (terminal?.foreground === null || terminal?.foreground === undefined) return "";
  return `${terminal.foreground.name}\0${terminal.foreground.cwd}`;
}

export function extractGeminiSlotHolders(slotsDoc: OrcaSlotsDoc | null): ReadonlySet<string> {
  const holders = new Set<string>();
  if (slotsDoc === null) return holders;
  for (const scope of slotsDoc.scopes) {
    if (!GEMINI_APP_SCOPE_PATTERN.test(scope.scope)) continue;
    for (const entry of scope.holders) {
      holders.add(entry.holder);
      holders.add(normalizeLeadRef(entry.holder));
    }
  }
  return holders;
}

const MERGE_INBOX_FROM = "orca:merge";

/** The queue head stays queued until it is reported, so a non-empty queue means an issue is still open. */
function hasUnfinishedQueue(roster: WorkGroupRosterDoc): boolean {
  return roster.issueQueue.length > 0 || roster.pendingQueueAdvance !== undefined;
}

function isWorkGroupCompleted(
  roster: WorkGroupRosterDoc,
  inbox: WorkGroupInboxDoc,
): boolean {
  if (hasUnfinishedQueue(roster)) return false;
  const leadNorm = normalizeLeadRef(roster.leadTerminalId);
  return inbox.entries.some((entry) => {
    if (entry.kind !== "done") return false;
    // A placeholder recovered from a label only counts once the real report replaces it.
    if (entry.recoveredFromLabel === true) return false;
    if (entry.from === MERGE_INBOX_FROM) return true;
    if (entry.role === "lead" || entry.role === "group_lead") return true;
    return normalizeLeadRef(entry.from) === leadNorm;
  });
}

export function extractCompletedGroupIds(
  rosters: readonly WorkGroupRosterDoc[],
  inboxesByGroupId: ReadonlyMap<string, WorkGroupInboxDoc | null>,
): ReadonlySet<string> {
  const completed = new Set<string>();
  for (const roster of rosters) {
    const inbox = inboxesByGroupId.get(roster.groupId);
    if (inbox !== undefined && inbox !== null && isWorkGroupCompleted(roster, inbox)) {
      completed.add(roster.groupId);
    }
  }
  return completed;
}

export class BoardActivityTracker {
  private readonly entries = new Map<AgentId, AgentActivityTrackerEntry>();
  /** Kept apart from what was really seen, so that taking it back takes nothing else along. */
  private readonly storedTimes = new Map<AgentId, string>();
  private readonly awaitingFirstRead = new Set<AgentId>();

  /** The conversation file has not been read yet, so silence proves nothing so far. */
  awaitFirstRead(agentId: AgentId): void {
    this.awaitingFirstRead.add(agentId);
  }

  settleFirstRead(agentId: AgentId): void {
    this.awaitingFirstRead.delete(agentId);
  }

  isAwaitingFirstRead(agentId: AgentId): boolean {
    return this.awaitingFirstRead.has(agentId);
  }

  /**
   * Until the first read settles, leaves out the last activity time, "stalled" and "done_idle". The
   * page judges "stalled" from that time by itself, and an old status time is no proof of silence.
   */
  withholdUnread(agent: AgentSummary): AgentSummary {
    if (!this.isAwaitingFirstRead(agent.id)) return agent;
    const silence = agent.anomaly?.kind === "stalled" || agent.anomaly?.kind === "done_idle";
    const shown = { ...agent, anomaly: silence ? null : agent.anomaly };
    delete shown.lastActivityAt;
    return shown;
  }

  record(params: {
    readonly agentId: AgentId;
    readonly status: AgentSummary["status"];
    readonly waitingKind: AgentSummary["waitingKind"];
    readonly activity: string | null;
    readonly turnSeq: number;
    readonly statusSince: string;
    readonly conversationSeq: number | undefined;
    readonly conversationActivityAt?: string | null;
    readonly terminal: HerdrTerminal | undefined;
    readonly nowIso: string;
  }): string {
    const prev = this.entries.get(params.agentId);
    const title = params.terminal?.title ?? "";
    const foregroundKey = foregroundKeyOf(params.terminal);
    const statusMsIso = toIsoIfValid(params.terminal?.status_ms);
    const createdMsIso = toIsoIfValid(params.terminal?.created_ms);
    const convActivityIso = params.conversationActivityAt ?? null;
    let lastActivityAt: string;
    if (prev === undefined) {
      lastActivityAt =
        maxIso([statusMsIso, createdMsIso, params.statusSince, convActivityIso]) ??
        params.statusSince;
    } else {
      const convAdvanced =
        params.conversationSeq !== undefined &&
        (prev.conversationSeq === undefined || params.conversationSeq > prev.conversationSeq);
      const changed =
        params.status !== prev.status ||
        params.waitingKind !== prev.waitingKind ||
        params.activity !== prev.activity ||
        params.turnSeq !== prev.turnSeq ||
        title !== prev.title ||
        foregroundKey !== prev.foregroundKey ||
        convAdvanced;
      lastActivityAt = changed
        ? (maxIso([
            prev.lastActivityAt,
            params.nowIso,
            statusMsIso,
            params.statusSince,
            convActivityIso,
          ]) ?? prev.lastActivityAt)
        : (maxIso([prev.lastActivityAt, statusMsIso, convActivityIso]) ?? prev.lastActivityAt);
    }
    this.entries.set(params.agentId, {
      lastActivityAt,
      status: params.status,
      waitingKind: params.waitingKind,
      activity: params.activity,
      turnSeq: params.turnSeq,
      title,
      foregroundKey,
      conversationSeq: params.conversationSeq ?? prev?.conversationSeq,
    });
    return this.getLastActivityAt(params.agentId) ?? lastActivityAt;
  }

  recordSummary(
    summary: AgentSummary,
    activity: string | null,
    convSeq: number | undefined,
    terminal: HerdrTerminal | undefined,
    nowIso: string,
    conversationActivityAt?: string | null,
  ): string {
    return this.record({
      agentId: summary.id,
      status: summary.status,
      waitingKind: summary.waitingKind,
      activity,
      turnSeq: summary.turnSeq,
      statusSince: summary.statusSince,
      conversationSeq: convSeq,
      ...(conversationActivityAt !== undefined ? { conversationActivityAt } : {}),
      terminal,
      nowIso,
    });
  }

  /** True when recording these times would show another last activity, later or earlier. */
  changesActivity(agentId: AgentId, times: ConversationTimes): boolean {
    const prev = this.entries.get(agentId);
    if (prev === undefined) return false;
    const storedAt = times.storedAt === undefined ? this.storedTimes.get(agentId) : times.storedAt;
    return maxIso([prev.lastActivityAt, times.lastActivityAt, storedAt]) !== this.getLastActivityAt(agentId);
  }

  recordConversationActivity(agentId: AgentId, times: ConversationTimes): void {
    const prev = this.entries.get(agentId);
    if (prev === undefined) return;
    if (times.storedAt === null) this.storedTimes.delete(agentId);
    else if (times.storedAt !== undefined) this.storedTimes.set(agentId, times.storedAt);
    const lastActivityAt = maxIso([prev.lastActivityAt, times.lastActivityAt]) ?? prev.lastActivityAt;
    this.entries.set(agentId, { ...prev, lastActivityAt });
  }

  advanceConversation(agentId: AgentId, conversationSeq: number, nowIso: string): void {
    const prev = this.entries.get(agentId);
    if (prev === undefined) return;
    if (prev.conversationSeq !== undefined && conversationSeq <= prev.conversationSeq) return;
    this.entries.set(agentId, {
      ...prev,
      lastActivityAt: maxIso([prev.lastActivityAt, nowIso]) ?? prev.lastActivityAt,
      conversationSeq,
    });
  }

  getLastActivityAt(agentId: AgentId): string | undefined {
    const seenAt = this.entries.get(agentId)?.lastActivityAt;
    return seenAt === undefined ? undefined : (maxIso([seenAt, this.storedTimes.get(agentId)]) ?? seenAt);
  }

  delete(agentId: AgentId): void {
    this.entries.delete(agentId);
    this.storedTimes.delete(agentId);
    this.awaitingFirstRead.delete(agentId);
  }
}
