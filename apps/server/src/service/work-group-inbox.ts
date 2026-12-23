import {
  RoleIdSchema,
  WORK_GROUP_INBOX_READ_RETENTION,
  WorkGroupInboxDocSchema,
  WorkGroupRosterDocSchema,
  workGroupInboxDocName,
  workGroupRosterDocName,
  type ReportKind,
  type ReportPayload,
  type WorkGroupDocGroupId,
  type WorkGroupInboxDoc,
  type WorkGroupInboxEntry,
  type WorkGroupMemberRecord,
  type WorkGroupPendingQueueAdvance,
  type WorkGroupQueueAdvanced,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { casUpdateDoc, readDocOrNull } from "./work-group-doc-cas.ts";
import {
  dequeueIssueFromRoster,
  formatQueueMismatchMessage,
  matchesPendingQueueAdvance,
  omitPendingQueueAdvance,
  validateDoneIssueForRoster,
  wakeLeadForReport,
} from "./work-group-queue.ts";
import { runInReportLane } from "./work-group-report-lane.ts";
import {
  resolveTerminalRef,
  sameTerminalRef,
  type MachineLookupContext,
  type ResolvedTerminalRef,
} from "./work-group-terminal-address.ts";

const DEFAULT_MEMBER_ROLE = "worker";
const REPORT_SUMMARY_MAX_LENGTH = 2000;

export function parseRoleLabelOrDefault(rawRole: string | undefined): string {
  if (rawRole !== undefined) {
    const parsed = RoleIdSchema.safeParse(rawRole);
    if (parsed.success) return parsed.data;
  }
  return DEFAULT_MEMBER_ROLE;
}

export function summarizeReportPayload(payload: ReportPayload): { readonly kind: ReportKind; readonly summary: string; readonly links: readonly string[] } {
  switch (payload.kind) {
    case "done": return { kind: "done", summary: payload.summary.slice(0, REPORT_SUMMARY_MAX_LENGTH), links: payload.links };
    case "decide": return { kind: "decide", summary: `${payload.question} -> ${payload.recommendation} (${payload.reason})`.slice(0, REPORT_SUMMARY_MAX_LENGTH), links: [] };
    case "stuck": return { kind: "stuck", summary: `${payload.where}: ${payload.needs} (${payload.tried})`.slice(0, REPORT_SUMMARY_MAX_LENGTH), links: [] };
  }
}

export function pruneInboxEntries(
  entries: readonly WorkGroupInboxEntry[],
  maxReadEntries = WORK_GROUP_INBOX_READ_RETENTION,
): WorkGroupInboxEntry[] {
  const totalRead = entries.reduce((count, entry) => (entry.read ? count + 1 : count), 0);
  let dropRemainingRead = Math.max(0, totalRead - maxReadEntries);
  const retained: WorkGroupInboxEntry[] = [];
  for (const entry of entries) {
    if (entry.read && dropRemainingRead > 0) { dropRemainingRead -= 1; continue; }
    retained.push(entry);
  }
  return retained;
}

/** 一次上报是谁的、第几号，记在哪个组。 */
export interface ReportTarget {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly groupId: WorkGroupDocGroupId;
  readonly resolvedMember: ResolvedTerminalRef;
  readonly role: string;
  readonly seq: number;
  readonly machineCtx: MachineLookupContext;
}

export interface DeliverReportParams extends ReportTarget {
  readonly fromRef: string;
  readonly kind: ReportKind;
  readonly summary: string;
  readonly links: readonly string[];
  readonly recoveredFromLabel: boolean;
  readonly nowIso: string;
  readonly reportIssueNumber?: number;
  readonly listedTerminals?: readonly HerdrTerminal[];
  readonly onReportAdvanced?: (groupId: WorkGroupDocGroupId) => void;
}

export type DeliverReportOutcome =
  | { readonly ok: true; readonly deduplicated: boolean; readonly deliveredReportSeq: number; readonly queueAdvanced?: WorkGroupQueueAdvanced }
  | { readonly ok: false; readonly code: "WORK_GROUP_NOT_FOUND" }
  | { readonly ok: false; readonly code: "INVALID_INPUT"; readonly field: string; readonly message: string }
  | { readonly ok: false; readonly code: "BACKEND_UNAVAILABLE"; readonly message: string };

function reportEntryId(target: Pick<ReportTarget, "resolvedMember" | "seq">): string {
  return `${target.resolvedMember.address}#${String(target.seq)}`;
}

function buildInboxEntry(params: DeliverReportParams): WorkGroupInboxEntry {
  return {
    id: reportEntryId(params), seq: params.seq, time: params.nowIso, from: params.fromRef,
    role: parseRoleLabelOrDefault(params.role), kind: params.kind, summary: params.summary, links: [...params.links],
    read: false, ...(params.recoveredFromLabel ? { recoveredFromLabel: true } : {}),
  };
}

/** 组员报的是哪张小单写在总结最前面：收件箱和叫醒负责人的话都用这一句，总结太长截的是后面。 */
function withMemberIssue(params: DeliverReportParams, isFromLead: boolean): DeliverReportParams {
  if (isFromLead || params.reportIssueNumber === undefined) return params;
  return { ...params, summary: `#${String(params.reportIssueNumber)} ${params.summary}`.slice(0, REPORT_SUMMARY_MAX_LENGTH) };
}

function isMemberRef(member: WorkGroupMemberRecord, ref: ResolvedTerminalRef, machineCtx: MachineLookupContext): boolean {
  return sameTerminalRef(member.terminalId, ref.terminalId, machineCtx) || sameTerminalRef(member.address, ref.address, machineCtx);
}

function upsertRosterMember(
  members: readonly WorkGroupMemberRecord[], resolvedMember: ResolvedTerminalRef, role: string, seq: number, machineCtx: MachineLookupContext,
): { readonly nextMembers: WorkGroupMemberRecord[]; readonly prevSeq: number; readonly deliveredSeq: number } {
  const validRole = parseRoleLabelOrDefault(role);
  const idx = members.findIndex((m) => isMemberRef(m, resolvedMember, machineCtx));
  if (idx < 0) {
    return { nextMembers: [...members, { terminalId: resolvedMember.terminalId, address: resolvedMember.address, role: validRole, deliveredReportSeq: seq }], prevSeq: 0, deliveredSeq: seq };
  }
  const existing = members[idx];
  const prevSeq = existing?.deliveredReportSeq ?? 0;
  const deliveredSeq = Math.max(prevSeq, seq);
  const updated: WorkGroupMemberRecord = { role: validRole, ...existing, terminalId: resolvedMember.terminalId, address: resolvedMember.address, deliveredReportSeq: deliveredSeq };
  return { nextMembers: members.map((item, i) => (i === idx ? updated : item)), prevSeq, deliveredSeq };
}

export function findReportEntry(entries: readonly WorkGroupInboxEntry[], target: ReportTarget): WorkGroupInboxEntry | undefined {
  const id = reportEntryId(target);
  return entries.find((item) => item.id === id || (item.seq === target.seq && sameTerminalRef(item.from, target.resolvedMember.terminalId, target.machineCtx)));
}

export async function readReportEntry(target: ReportTarget): Promise<WorkGroupInboxEntry | undefined> {
  const inboxDoc = await readDocOrNull(target.herdrClient, workGroupInboxDocName(target.groupId), (raw) => WorkGroupInboxDocSchema.parse(raw));
  return findReportEntry(inboxDoc.value?.entries ?? [], target);
}

/** 写进收件箱，返回写完后收件箱里的那条：正式的替换占位，其余情况已有的那条不动。 */
function upsertInboxEntryCas(params: DeliverReportParams, entry: WorkGroupInboxEntry): Promise<WorkGroupInboxEntry> {
  return casUpdateDoc<WorkGroupInboxDoc, WorkGroupInboxEntry>({
    herdrClient: params.herdrClient,
    herdrDispatch: params.herdrDispatch,
    docName: workGroupInboxDocName(params.groupId),
    parseDoc: (raw) => WorkGroupInboxDocSchema.parse(raw),
    mutate: (current) => {
      const base: WorkGroupInboxDoc = current ?? { groupId: params.groupId, entries: [] };
      const prev = findReportEntry(base.entries, params);
      if (prev === undefined) {
        return { nextDoc: { groupId: params.groupId, entries: pruneInboxEntries([...base.entries, entry]) }, shouldWrite: true, result: entry };
      }
      if (prev.recoveredFromLabel !== true || params.recoveredFromLabel) return { nextDoc: base, shouldWrite: false, result: prev };
      const upgraded: WorkGroupInboxEntry = { ...entry, recoveredFromLabel: false };
      return { nextDoc: { groupId: params.groupId, entries: base.entries.map((item) => (item === prev ? upgraded : item)) }, shouldWrite: true, result: upgraded };
    },
  });
}

/** 把已送达序号推到这一次（只增不减），返回推进后的序号；组不在了返回 null。`clearPending` 为真时一并收掉这一次的换单记录。 */
export function advanceDeliveredSeqCas(target: ReportTarget, clearPending: boolean): Promise<number | null> {
  return casUpdateDoc<WorkGroupRosterDoc, number | null>({
    herdrClient: target.herdrClient, herdrDispatch: target.herdrDispatch,
    docName: workGroupRosterDocName(target.groupId), parseDoc: (raw) => WorkGroupRosterDocSchema.parse(raw),
    mutate: (current) => {
      if (current === null) return { nextDoc: null, shouldWrite: false, result: null };
      const upserted = upsertRosterMember(current.members, target.resolvedMember, target.role, target.seq, target.machineCtx);
      const base = clearPending && matchesPendingQueueAdvance(current.pendingQueueAdvance, target.resolvedMember, target.seq, target.machineCtx)
        ? omitPendingQueueAdvance(current) : current;
      const shouldWrite = target.seq > upserted.prevSeq || base !== current;
      return { nextDoc: { ...base, members: upserted.nextMembers }, shouldWrite, result: upserted.deliveredSeq };
    },
  });
}

/** 换到一半的那次已经跟负责人说过了（只是正式那句一直没补来）：不再拦着后面的上报。 */
function isPendingAdvanceTold(roster: WorkGroupRosterDoc, pending: WorkGroupPendingQueueAdvance, machineCtx: MachineLookupContext): boolean {
  return roster.members.some((m) => m.deliveredReportSeq >= pending.seq && isMemberRef(m, resolveTerminalRef(pending.from, machineCtx), machineCtx));
}

type BeginQueuedOutcome =
  | { readonly status: "not_found" }
  | { readonly status: "pending_conflict"; readonly pending: WorkGroupPendingQueueAdvance }
  | { readonly status: "queue_mismatch"; readonly actualHead: number | null }
  | { readonly status: "ready"; readonly pending: WorkGroupPendingQueueAdvance; readonly leadRef: string };

function beginQueuedReportCas(params: DeliverReportParams, expectedQueueHead: number | undefined): Promise<BeginQueuedOutcome> {
  return casUpdateDoc<WorkGroupRosterDoc, BeginQueuedOutcome>({
    herdrClient: params.herdrClient, herdrDispatch: params.herdrDispatch,
    docName: workGroupRosterDocName(params.groupId), parseDoc: (raw) => WorkGroupRosterDocSchema.parse(raw),
    mutate: (current) => {
      if (current === null) return { nextDoc: null, shouldWrite: false, result: { status: "not_found" } };
      const existingPending = current.pendingQueueAdvance;
      if (existingPending !== undefined) {
        const resuming: boolean = matchesPendingQueueAdvance(existingPending, params.resolvedMember, params.seq, params.machineCtx);
        if (resuming) return { nextDoc: current, shouldWrite: false, result: { status: "ready", pending: existingPending, leadRef: current.leadTerminalId } };
        if (!isPendingAdvanceTold(current, existingPending, params.machineCtx)) {
          return { nextDoc: current, shouldWrite: false, result: { status: "pending_conflict", pending: existingPending } };
        }
      }
      if (expectedQueueHead === undefined) return { nextDoc: current, shouldWrite: false, result: { status: "queue_mismatch", actualHead: current.issueQueue[0] ?? null } };
      const dequeued = dequeueIssueFromRoster(current, expectedQueueHead);
      if (!dequeued.ok) return { nextDoc: current, shouldWrite: false, result: { status: "queue_mismatch", actualHead: dequeued.actualHead } };
      const pending: WorkGroupPendingQueueAdvance = { from: params.resolvedMember.terminalId, seq: params.seq, completedIssue: dequeued.queueAdvanced.completedIssue, nextIssue: dequeued.queueAdvanced.nextIssue, remainingIssues: dequeued.queueAdvanced.remainingIssues };
      return { nextDoc: { ...current, issueNumber: dequeued.issueNumber, issueQueue: dequeued.issueQueue, completedIssues: dequeued.completedIssues, pendingQueueAdvance: pending }, shouldWrite: true, result: { status: "ready", pending, leadRef: current.leadTerminalId } };
    },
  });
}

function sendWake(params: DeliverReportParams, entry: WorkGroupInboxEntry, leadRef: string, queueAdvanced?: WorkGroupQueueAdvanced): Promise<WorkGroupQueueAdvanced | undefined> {
  return wakeLeadForReport({
    herdrClient: params.herdrClient, herdrDispatch: params.herdrDispatch, leadRef,
    baseText: `[${params.groupId}] ${params.resolvedMember.terminalId} (${entry.role}) ${entry.kind} #${String(params.seq)}: ${entry.summary}`,
    machineCtx: params.machineCtx,
    ...(params.listedTerminals !== undefined ? { listedTerminals: params.listedTerminals } : {}),
    ...(queueAdvanced !== undefined ? { queueAdvanced } : {}),
    onNotify: () => { params.onReportAdvanced?.(params.groupId); },
  });
}

function isReportFromLead(params: DeliverReportParams, roster: WorkGroupRosterDoc): boolean {
  return sameTerminalRef(roster.leadTerminalId, params.resolvedMember.terminalId, params.machineCtx) || sameTerminalRef(roster.leadTerminalId, params.resolvedMember.address, params.machineCtx);
}

function checkDoneQueueTarget(params: DeliverReportParams, roster: WorkGroupRosterDoc, isFromLead: boolean): { readonly ok: true; readonly expectedHead?: number } | { readonly ok: false; readonly message: string } {
  if (params.recoveredFromLabel || params.kind !== "done") return { ok: true };
  const reporterTicket = params.listedTerminals?.find((t) => t.address === params.resolvedMember.address)?.labels["orca.ticket"];
  const validation = validateDoneIssueForRoster(roster, isFromLead, params.summary, params.reportIssueNumber, reporterTicket);
  if (!validation.ok) return { ok: false, message: validation.message };
  return validation.advanceFromIssue !== undefined ? { ok: true, expectedHead: validation.advanceFromIssue } : { ok: true };
}

async function deliverQueuedReport(params: DeliverReportParams, entry: WorkGroupInboxEntry, expectedQueueHead: number | undefined): Promise<DeliverReportOutcome> {
  const began = await beginQueuedReportCas(params, expectedQueueHead);
  if (began.status === "not_found") return { ok: false, code: "WORK_GROUP_NOT_FOUND" };
  if (began.status === "pending_conflict") {
    return { ok: false, code: "BACKEND_UNAVAILABLE", message: `Queued report advance for #${String(began.pending.completedIssue)} (seq ${String(began.pending.seq)}) is still pending completion.` };
  }
  if (began.status === "queue_mismatch") {
    return { ok: false, code: "INVALID_INPUT", field: "report.issueNumber", message: formatQueueMismatchMessage(expectedQueueHead ?? began.actualHead ?? 0, began.actualHead) };
  }
  const { completedIssue, nextIssue, remainingIssues } = began.pending;
  return recordAndWake(params, entry, began.leadRef, { completedIssue, nextIssue, remainingIssues });
}

/** 先叫醒再推进序号：序号到了就是负责人已经知道；中途失败或后台重启，再来一次会接着叫，不会当成重复。 */
async function recordAndWake(params: DeliverReportParams, entry: WorkGroupInboxEntry, leadRef: string, advance?: WorkGroupQueueAdvanced): Promise<DeliverReportOutcome> {
  const recorded = await upsertInboxEntryCas(params, entry);
  const queueAdvanced = await sendWake(params, recorded, leadRef, advance);
  const deliveredReportSeq = await advanceDeliveredSeqCas(params, recorded.recoveredFromLabel !== true);
  if (deliveredReportSeq === null) return { ok: false, code: "WORK_GROUP_NOT_FOUND" };
  return { ok: true, deduplicated: false, deliveredReportSeq, ...(queueAdvanced !== undefined ? { queueAdvanced } : {}) };
}

/**
 * 序号到了只说明负责人被叫过或这次被拒过，不等于正式办完：
 * 收件箱里还是占位、这一号没有条目（被拒后撤掉了）、换单还没收尾，这三种正式的都要照常处理。
 */
async function isFormallySettled(params: DeliverReportParams, roster: WorkGroupRosterDoc, deliveredSeq: number): Promise<boolean> {
  if (matchesPendingQueueAdvance(roster.pendingQueueAdvance, params.resolvedMember, params.seq, params.machineCtx)) return false;
  const recorded = await readReportEntry(params);
  return recorded === undefined ? deliveredSeq > params.seq : recorded.recoveredFromLabel !== true;
}

async function readRosterForReport(target: ReportTarget): Promise<{ readonly roster: WorkGroupRosterDoc; readonly deliveredSeq: number } | null> {
  const { value: roster } = await readDocOrNull(target.herdrClient, workGroupRosterDocName(target.groupId), (raw) => WorkGroupRosterDocSchema.parse(raw));
  if (roster === null) return null;
  const member = roster.members.find((m) => isMemberRef(m, target.resolvedMember, target.machineCtx));
  return { roster, deliveredSeq: member?.deliveredReportSeq ?? 0 };
}

/** 已经排到队里的人用；外面用 `deliverWorkGroupReport`。 */
export async function deliverInLane(params: DeliverReportParams): Promise<DeliverReportOutcome> {
  const state = await readRosterForReport(params);
  if (state === null) return { ok: false, code: "WORK_GROUP_NOT_FOUND" };
  const { roster, deliveredSeq } = state;
  if (deliveredSeq >= params.seq && (params.recoveredFromLabel || (await isFormallySettled(params, roster, deliveredSeq)))) {
    return { ok: true, deduplicated: true, deliveredReportSeq: deliveredSeq };
  }
  const isFromLead = isReportFromLead(params, roster);
  const entry = buildInboxEntry(withMemberIssue(params, isFromLead));
  if (matchesPendingQueueAdvance(roster.pendingQueueAdvance, params.resolvedMember, params.seq, params.machineCtx)) {
    return deliverQueuedReport(params, entry, undefined);
  }
  const target = checkDoneQueueTarget(params, roster, isFromLead);
  if (!target.ok) return { ok: false, code: "INVALID_INPUT", field: "report.issueNumber", message: target.message };
  if (target.expectedHead !== undefined) return deliverQueuedReport(params, entry, target.expectedHead);
  return recordAndWake(params, entry, roster.leadTerminalId);
}

export function deliverWorkGroupReport(params: DeliverReportParams): Promise<DeliverReportOutcome> {
  return runInReportLane(params, () => deliverInLane(params));
}

/** 先看到标签：只把占位放进收件箱，不推进序号、不叫醒。返回这一次是否还等着叫醒负责人。 */
export function recordReportPlaceholder(params: DeliverReportParams): Promise<boolean> {
  return runInReportLane(params, async () => {
    const state = await readRosterForReport(params);
    if (state === null || state.deliveredSeq >= params.seq) return false;
    await upsertInboxEntryCas(params, buildInboxEntry(params));
    return true;
  });
}

export function findMemberRoleFromTerminals(
  terminals: readonly HerdrTerminal[],
  resolvedMember: ResolvedTerminalRef,
): string {
  const hit = terminals.find((t) => t.address === resolvedMember.address);
  return parseRoleLabelOrDefault(hit?.labels["orca.role"]);
}
