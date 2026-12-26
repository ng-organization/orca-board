import type { ListQuotaOutput, WorkGroupRosterDoc } from "@orca-board/contract";
import type { HerdrReadParams, HerdrReadResult, HerdrTerminal } from "../adapters/herdr-types.ts";
import {
  accountExhaustedWindowDetail,
  findLeadTerminal,
  findQuotaAccountByAlias,
  hasWorkingChild,
  isAccountQuotaExhausted,
  normalizeLeadRef,
} from "./work-group-supervisor-quota.ts";

const MS_PER_MINUTE = 60_000;
const MS_PER_SECOND = 1_000;
const SCREEN_TAIL_LINES = 30;
const GEMINI_APP_SCOPE_PATTERN = /^resource:[^:]+:gemini_app(?::|$)/u;

const QUOTA_ERROR_PATTERNS: readonly RegExp[] = [
  /quota\s+(?:limit\s+)?reached/iu,
  /individual\s+quota(?:\s+exhausted)?/iu,
  /usage\s+limit\s+reached/iu,
  /(?:you['’]?ve\s+)?hit\s+your\s+(?:\d+[-\s]?(?:hour|hr|h|day|d)\s+)?limit/iu,
];

const QUOTA_PROMPT_PATTERNS: readonly RegExp[] = [
  /wait\s+until\s+quota\s+resets/iu,
  ...QUOTA_ERROR_PATTERNS,
];

const ACCOUNT_SWITCH_STOP_PATTERN =
  /automatic\s+continue\s+stopped[^\n]*your\s+login\s+changed\s+or\s+ended/iu;

const ANY_QUOTA_OR_SWITCH_HINT_PATTERN =
  /automatic\s+continue\s+stopped[^\n]*your\s+login\s+changed\s+or\s+ended|wait\s+until\s+quota\s+resets|quota\s+(?:limit\s+)?reached|individual\s+quota(?:\s+exhausted)?|usage\s+limit\s+reached|(?:you['’]?ve\s+)?hit\s+your\s+(?:\d+[-\s]?(?:hour|hr|h|day|d)\s+)?limit/giu;

type IdCollection = ReadonlySet<string> | readonly string[] | { has(id: string): boolean };

interface SlotHolderLike {
  readonly scope: string;
  readonly holders: readonly { readonly holder: string }[];
}

interface LeadStallEvent {
  readonly kind: "lead_stalled";
  readonly dedupeKey: string;
  readonly groupId: string;
  readonly leadAddress: string;
  readonly leadName: string;
  readonly idleMinutes: number;
  readonly statusMs: number;
  readonly summary: string;
}

interface LeadHealthEvent {
  readonly kind: "lead_missing" | "lead_error";
  readonly dedupeKey: string;
  readonly groupId: string;
  readonly leadRef: string;
  readonly summary: string;
}

type QuotaExhaustionSource = "terminal_status" | "screen_prompt" | "quota_data";

interface QuotaExhaustionVerdict {
  readonly exhausted: boolean;
  readonly source: QuotaExhaustionSource | null;
  readonly reason: string | null;
}

type ScreenReadResult = string | Pick<HerdrReadResult, "text"> | { readonly valueOf: () => string };
type ScreenReaderFn = (params: HerdrReadParams) => Promise<ScreenReadResult>;

function collectionHas(collection: IdCollection | undefined, id: string): boolean {
  if (collection === undefined) return false;
  if ("has" in collection && typeof collection.has === "function") return collection.has(id);
  return Array.isArray(collection) && collection.includes(id);
}

function collectGroupRefs(roster: WorkGroupRosterDoc, leadAddress: string): Set<string> {
  const refs = new Set<string>([roster.leadTerminalId, normalizeLeadRef(roster.leadTerminalId), leadAddress]);
  for (const member of roster.members) {
    refs.add(member.terminalId);
    refs.add(normalizeLeadRef(member.terminalId));
    refs.add(member.address);
    refs.add(normalizeLeadRef(member.address));
  }
  return refs;
}

function groupHoldsGeminiSlot(
  slots: readonly SlotHolderLike[] | undefined,
  groupRefs: ReadonlySet<string>,
): boolean {
  if (slots === undefined || slots.length === 0) return false;
  return slots.some(
    (slot) =>
      GEMINI_APP_SCOPE_PATTERN.test(slot.scope) &&
      slot.holders.some((entry) => groupRefs.has(entry.holder) || groupRefs.has(normalizeLeadRef(entry.holder))),
  );
}

function evaluateStalledLead(params: {
  readonly roster: WorkGroupRosterDoc;
  readonly terminals: readonly HerdrTerminal[];
  readonly slots: readonly SlotHolderLike[] | undefined;
  readonly thresholdMs: number;
  readonly nowMs: number;
  readonly matchesRef?: (address: string, leadTerminalId: string) => boolean;
}): LeadStallEvent | null {
  const lead = findLeadTerminal(params.terminals, params.roster.leadTerminalId, params.matchesRef);
  if (lead === undefined || lead.state !== "live" || lead.status?.state !== "done") return null;
  const statusMs = lead.status_ms;
  if (statusMs === null || statusMs === undefined || params.nowMs - statusMs < params.thresholdMs) return null;
  if (hasWorkingChild(params.terminals, lead.address)) return null;
  if (groupHoldsGeminiSlot(params.slots, collectGroupRefs(params.roster, lead.address))) return null;
  const idleMinutes = Math.floor((params.nowMs - statusMs) / MS_PER_MINUTE);
  const leadName = lead.labels["orca.name"] ?? lead.name ?? lead.address;
  return {
    kind: "lead_stalled",
    dedupeKey: `stall:${params.roster.groupId}:${lead.address}:${String(statusMs)}`,
    groupId: params.roster.groupId,
    leadAddress: lead.address,
    leadName,
    idleMinutes,
    statusMs,
    summary: `Lead "${leadName}" has been idle in done state for ${String(idleMinutes)} min`,
  };
}

interface DetectStalledLeadsInput {
  readonly rosters: readonly WorkGroupRosterDoc[];
  readonly terminals: readonly HerdrTerminal[];
  readonly slots?: readonly SlotHolderLike[];
  readonly completedGroupIds?: IdCollection;
  readonly activeMergeGroupIds?: IdCollection;
  readonly waitingBackgroundGroupIds?: IdCollection;
  readonly limits: { readonly stallMinutes: number };
  readonly nowMs: number;
  readonly matchesRef?: (address: string, leadTerminalId: string) => boolean;
}

export function detectStalledLeads(input: DetectStalledLeadsInput): readonly LeadStallEvent[] {
  const thresholdMs = input.limits.stallMinutes * MS_PER_MINUTE;
  const events: LeadStallEvent[] = [];
  for (const roster of input.rosters) {
    if (collectionHas(input.completedGroupIds, roster.groupId)) continue;
    if (collectionHas(input.activeMergeGroupIds, roster.groupId)) continue;
    if (collectionHas(input.waitingBackgroundGroupIds, roster.groupId)) continue;
    const event = evaluateStalledLead({
      roster, terminals: input.terminals, slots: input.slots, thresholdMs, nowMs: input.nowMs,
      ...(input.matchesRef !== undefined ? { matchesRef: input.matchesRef } : {}),
    });
    if (event !== null) events.push(event);
  }
  return events;
}

interface DetectDeadOrErroredLeadsInput {
  readonly rosters: readonly WorkGroupRosterDoc[];
  readonly terminals: readonly HerdrTerminal[];
  readonly completedGroupIds?: IdCollection;
  readonly handledQuotaGroupIds?: IdCollection;
  readonly limits: { readonly newGroupGraceSeconds: number };
  readonly nowMs: number;
  readonly matchesRef?: (address: string, leadTerminalId: string) => boolean;
}

function evaluateLeadHealth(params: {
  readonly roster: WorkGroupRosterDoc;
  readonly terminals: readonly HerdrTerminal[];
  readonly handledQuotaGroupIds: IdCollection | undefined;
  readonly graceMs: number;
  readonly nowMs: number;
  readonly matchesRef?: (address: string, leadTerminalId: string) => boolean;
}): LeadHealthEvent | null {
  const { roster } = params;
  const lead = findLeadTerminal(params.terminals, roster.leadTerminalId, params.matchesRef);
  if (lead === undefined || lead.state === "finished") {
    const createdMs = Date.parse(roster.createdAt);
    if (Number.isFinite(createdMs) && params.nowMs - createdMs < params.graceMs) return null;
    const detail = lead === undefined ? "terminal is missing" : "terminal has finished";
    return {
      kind: "lead_missing",
      dedupeKey: `missing:${roster.groupId}:${roster.leadTerminalId}`,
      groupId: roster.groupId,
      leadRef: roster.leadTerminalId,
      summary: `Lead "${roster.leadTerminalId}" in group "${roster.groupId}" ${detail}`,
    };
  }
  if (lead.status?.state !== "error" || collectionHas(params.handledQuotaGroupIds, roster.groupId)) return null;
  const statusMs = lead.status_ms ?? 0;
  const msg = lead.status.msg;
  const detail = msg !== undefined && msg.length > 0 ? `: ${msg}` : "";
  return {
    kind: "lead_error",
    dedupeKey: `error:${roster.groupId}:${lead.address}:${String(statusMs)}`,
    groupId: roster.groupId,
    leadRef: lead.address,
    summary: `Lead "${lead.address}" in group "${roster.groupId}" is in error state${detail}`,
  };
}

export function detectDeadOrErroredLeads(input: DetectDeadOrErroredLeadsInput): readonly LeadHealthEvent[] {
  const graceMs = input.limits.newGroupGraceSeconds * MS_PER_SECOND;
  const events: LeadHealthEvent[] = [];
  for (const roster of input.rosters) {
    if (collectionHas(input.completedGroupIds, roster.groupId)) continue;
    const event = evaluateLeadHealth({
      roster,
      terminals: input.terminals,
      handledQuotaGroupIds: input.handledQuotaGroupIds,
      graceMs,
      nowMs: input.nowMs,
      ...(input.matchesRef !== undefined ? { matchesRef: input.matchesRef } : {}),
    });
    if (event !== null) events.push(event);
  }
  return events;
}

export function matchQuotaErrorText(text: string): string | null {
  for (const pattern of QUOTA_ERROR_PATTERNS) {
    const match = pattern.exec(text);
    if (match !== null) return match[0];
  }
  return null;
}

export function isStoppedByAccountSwitch(screen: string): boolean {
  const matches = [...screen.matchAll(ANY_QUOTA_OR_SWITCH_HINT_PATTERN)];
  const last = matches[matches.length - 1];
  return last !== undefined && ACCOUNT_SWITCH_STOP_PATTERN.test(last[0]);
}

function unwrapScreenText(result: ScreenReadResult): string {
  if (typeof result === "string") return result;
  if ("text" in result && typeof result.text === "string") return result.text;
  const value: unknown = result.valueOf();
  return typeof value === "string" ? value : "";
}

function matchScreenQuotaPrompt(recentScreen: string): string | null {
  for (const pattern of QUOTA_PROMPT_PATTERNS) {
    const match = pattern.exec(recentScreen);
    if (match !== null) return match[0];
  }
  return null;
}

interface DetectLeadQuotaExhaustionInput {
  readonly lead: HerdrTerminal;
  readonly terminals: readonly HerdrTerminal[];
  readonly readScreen?: ScreenReaderFn;
  readonly quotaOutput?: ListQuotaOutput;
  readonly resolvedAccountAlias?: string;
  readonly waitingForBackground?: boolean;
}

const NO_EXHAUSTION: QuotaExhaustionVerdict = { exhausted: false, source: null, reason: null };

export async function detectLeadQuotaExhaustion(
  input: DetectLeadQuotaExhaustionInput,
): Promise<QuotaExhaustionVerdict> {
  const state = input.lead.status?.state;
  if (state !== "error" && state !== "done" && state !== "blocked") return NO_EXHAUSTION;
  if (input.waitingForBackground === true) return NO_EXHAUSTION;

  let recentScreen: string | null = null;
  if (input.readScreen !== undefined) {
    const raw = await input.readScreen({ terminal: input.lead.address, lines: SCREEN_TAIL_LINES });
    recentScreen = unwrapScreenText(raw).split(/\r?\n/u).slice(-SCREEN_TAIL_LINES).join("\n");
    if (isStoppedByAccountSwitch(recentScreen)) return NO_EXHAUSTION;
  }

  const statusMsg = input.lead.status?.msg;
  if (state === "error" && statusMsg !== undefined && statusMsg.length > 0 && matchQuotaErrorText(statusMsg) !== null) {
    return { exhausted: true, source: "terminal_status", reason: statusMsg };
  }
  if (recentScreen !== null) {
    const matchedPrompt = matchScreenQuotaPrompt(recentScreen);
    if (matchedPrompt !== null) return { exhausted: true, source: "screen_prompt", reason: matchedPrompt };
  }
  if (!hasWorkingChild(input.terminals, input.lead.address)) {
    const alias = input.resolvedAccountAlias ?? input.lead.labels["orca.account"];
    const account = findQuotaAccountByAlias(input.quotaOutput, alias);
    if (account !== null && isAccountQuotaExhausted(account)) {
      return { exhausted: true, source: "quota_data", reason: accountExhaustedWindowDetail(account) ?? "quota reached 100%" };
    }
  }
  return NO_EXHAUSTION;
}
