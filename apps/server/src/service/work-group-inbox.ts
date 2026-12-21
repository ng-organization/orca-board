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
import {
  sameTerminalRef,
  type MachineLookupContext,
  type ResolvedTerminalRef,
} from "./work-group-terminal-address.ts";

const DEFAULT_MEMBER_ROLE = "worker";

export function parseRoleLabelOrDefault(rawRole: string | undefined): string {
  if (rawRole !== undefined) {
    const parsed = RoleIdSchema.safeParse(rawRole);
    if (parsed.success) return parsed.data;
  }
  return DEFAULT_MEMBER_ROLE;
}

export function summarizeReportPayload(payload: ReportPayload): { readonly kind: ReportKind; readonly summary: string; readonly links: readonly string[] } {
  switch (payload.kind) {
    case "done": return { kind: "done", summary: payload.summary.slice(0, 2000), links: payload.links };
    case "decide": return { kind: "decide", summary: `${payload.question} -> ${payload.recommendation} (${payload.reason})`.slice(0, 2000), links: [] };
    case "stuck": return { kind: "stuck", summary: `${payload.where}: ${payload.needs} (${payload.tried})`.slice(0, 2000), links: [] };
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

export interface DeliverReportParams {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly groupId: WorkGroupDocGroupId;
  readonly fromRef: string;
  readonly resolvedMember: ResolvedTerminalRef;
  readonly role: string;
  readonly seq: number;
  readonly kind: ReportKind;
  readonly summary: string;
  readonly links: readonly string[];
  readonly recoveredFromLabel: boolean;
  readonly nowIso: string;
  readonly machineCtx: MachineLookupContext;
  readonly reportIssueNumber?: number;
  readonly listedTerminals?: readonly HerdrTerminal[];
  readonly onReportAdvanced?: (groupId: WorkGroupDocGroupId) => void;
}

export type DeliverReportOutcome =
  | { readonly ok: true; readonly deduplicated: boolean; readonly deliveredReportSeq: number; readonly queueAdvanced?: WorkGroupQueueAdvanced }
  | { readonly ok: false; readonly code: "WORK_GROUP_NOT_FOUND" }
  | { readonly ok: false; readonly code: "INVALID_INPUT"; readonly field: string; readonly message: string }
  | { readonly ok: false; readonly code: "BACKEND_UNAVAILABLE"; readonly message: string };

function buildInboxEntry(params: DeliverReportParams): WorkGroupInboxEntry {
  return {
    id: `${params.resolvedMember.address}#${String(params.seq)}`, seq: params.seq, time: params.nowIso, from: params.fromRef,
    role: parseRoleLabelOrDefault(params.role), kind: params.kind, summary: params.summary, links: [...params.links],
    read: false, ...(params.recoveredFromLabel ? { recoveredFromLabel: true } : {}),
  };
}

function upsertRosterMember(
  members: readonly WorkGroupMemberRecord[], resolvedMember: ResolvedTerminalRef, role: string, seq: number, machineCtx: MachineLookupContext,
): { readonly nextMembers: WorkGroupMemberRecord[]; readonly prevSeq: number; readonly deliveredSeq: number } {
  const validRole = parseRoleLabelOrDefault(role);
  const idx = members.findIndex((m) => sameTerminalRef(m.terminalId, resolvedMember.terminalId, machineCtx) || sameTerminalRef(m.address, resolvedMember.address, machineCtx));
  if (idx < 0) {
    return { nextMembers: [...members, { terminalId: resolvedMember.terminalId, address: resolvedMember.address, role: validRole, deliveredReportSeq: seq }], prevSeq: 0, deliveredSeq: seq };
  }
  const existing = members[idx];
  const prevSeq = existing?.deliveredReportSeq ?? 0;
  const deliveredSeq = Math.max(prevSeq, seq);
  const updated: WorkGroupMemberRecord = { terminalId: resolvedMember.terminalId, address: resolvedMember.address, role: existing?.role ?? validRole, deliveredReportSeq: deliveredSeq };
  return { nextMembers: members.map((item, i) => (i === idx ? updated : item)), prevSeq, deliveredSeq };
}

type InboxUpsertOutcome = "inserted" | "upgraded" | "duplicate";

function findMatchingInboxIndex(
  entries: readonly WorkGroupInboxEntry[],
  entry: WorkGroupInboxEntry,
  machineCtx: MachineLookupContext,
): number {
  return entries.findIndex(
    (item) =>
      item.id === entry.id ||
      (item.seq === entry.seq && sameTerminalRef(item.from, entry.from, machineCtx)),
  );
}

async function upsertInboxEntryCas(
  params: DeliverReportParams,
  entry: WorkGroupInboxEntry,
): Promise<InboxUpsertOutcome> {
  return casUpdateDoc<WorkGroupInboxDoc, InboxUpsertOutcome>({
    herdrClient: params.herdrClient,
    herdrDispatch: params.herdrDispatch,
    docName: workGroupInboxDocName(params.groupId),
    parseDoc: (raw) => WorkGroupInboxDocSchema.parse(raw),
    mutate: (current) => {
      const base: WorkGroupInboxDoc = current ?? { groupId: params.groupId, entries: [] };
      const existingIdx = findMatchingInboxIndex(base.entries, entry, params.machineCtx);
      if (existingIdx >= 0) {
        const prev = base.entries[existingIdx];
        if (prev?.recoveredFromLabel === true && !params.recoveredFromLabel) {
          const upgraded: WorkGroupInboxEntry = { ...entry, recoveredFromLabel: false };
          const entries = base.entries.map((item, i) => (i === existingIdx ? upgraded : item));
          return { nextDoc: { groupId: params.groupId, entries }, shouldWrite: true, result: "upgraded" };
        }
        return { nextDoc: base, shouldWrite: false, result: "duplicate" };
      }
      const pruned = pruneInboxEntries([...base.entries, entry]);
      return { nextDoc: { groupId: params.groupId, entries: pruned }, shouldWrite: true, result: "inserted" };
    },
  });
}

async function hasRecoverablePlaceholder(
  params: DeliverReportParams,
  entry: WorkGroupInboxEntry,
): Promise<boolean> {
  const inboxDoc = await readDocOrNull(params.herdrClient, workGroupInboxDocName(params.groupId), (raw) =>
    WorkGroupInboxDocSchema.parse(raw),
  );
  const entries = inboxDoc.value?.entries ?? [];
  const idx = findMatchingInboxIndex(entries, entry, params.machineCtx);
  return idx >= 0 && entries[idx]?.recoveredFromLabel === true;
}

interface RosterAdvanceOutcome {
  readonly found: boolean;
  readonly advanced: boolean;
  readonly deliveredSeq: number;
  readonly leadRef: string;
}

function advanceRosterSeqCas(params: DeliverReportParams): Promise<RosterAdvanceOutcome> {
  return casUpdateDoc<WorkGroupRosterDoc, RosterAdvanceOutcome>({
    herdrClient: params.herdrClient, herdrDispatch: params.herdrDispatch,
    docName: workGroupRosterDocName(params.groupId), parseDoc: (raw) => WorkGroupRosterDocSchema.parse(raw),
    mutate: (current) => {
      if (current === null) return { nextDoc: null, shouldWrite: false, result: { found: false, advanced: false, deliveredSeq: 0, leadRef: "" } };
      const upserted = upsertRosterMember(current.members, params.resolvedMember, params.role, params.seq, params.machineCtx);
      const advanced = params.seq > upserted.prevSeq;
      const base = matchesPendingQueueAdvance(current.pendingQueueAdvance, params.resolvedMember, params.seq, params.machineCtx)
        ? omitPendingQueueAdvance(current) : current;
      const shouldWrite = advanced || upserted.nextMembers.length !== current.members.length || base !== current;
      return { nextDoc: { ...base, members: upserted.nextMembers }, shouldWrite, result: { found: true, advanced, deliveredSeq: upserted.deliveredSeq, leadRef: current.leadTerminalId } };
    },
  });
}

type BeginQueuedOutcome =
  | { readonly status: "not_found" }
  | { readonly status: "already_delivered"; readonly deliveredSeq: number }
  | { readonly status: "pending_conflict"; readonly pending: WorkGroupPendingQueueAdvance }
  | { readonly status: "queue_mismatch"; readonly actualHead: number | null }
  | { readonly status: "ready"; readonly pending: WorkGroupPendingQueueAdvance; readonly leadRef: string };

function beginQueuedReportCas(params: DeliverReportParams, expectedQueueHead: number | undefined): Promise<BeginQueuedOutcome> {
  return casUpdateDoc<WorkGroupRosterDoc, BeginQueuedOutcome>({
    herdrClient: params.herdrClient, herdrDispatch: params.herdrDispatch,
    docName: workGroupRosterDocName(params.groupId), parseDoc: (raw) => WorkGroupRosterDocSchema.parse(raw),
    mutate: (current) => {
      if (current === null) return { nextDoc: null, shouldWrite: false, result: { status: "not_found" } };
      const prevSeq = current.members.find((m) => sameTerminalRef(m.terminalId, params.resolvedMember.terminalId, params.machineCtx) || sameTerminalRef(m.address, params.resolvedMember.address, params.machineCtx))?.deliveredReportSeq ?? 0;
      if (params.seq <= prevSeq) return { nextDoc: current, shouldWrite: false, result: { status: "already_delivered", deliveredSeq: prevSeq } };
      const existingPending = current.pendingQueueAdvance;
      if (existingPending !== undefined) {
        return matchesPendingQueueAdvance(existingPending, params.resolvedMember, params.seq, params.machineCtx)
          ? { nextDoc: current, shouldWrite: false, result: { status: "ready", pending: existingPending, leadRef: current.leadTerminalId } }
          : { nextDoc: current, shouldWrite: false, result: { status: "pending_conflict", pending: existingPending } };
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
    baseText: `[${params.groupId}] ${params.resolvedMember.terminalId} (${entry.role}) ${params.kind} #${String(params.seq)}: ${params.summary}`,
    machineCtx: params.machineCtx,
    ...(params.listedTerminals !== undefined ? { listedTerminals: params.listedTerminals } : {}),
    ...(queueAdvanced !== undefined ? { queueAdvanced } : {}),
    onNotify: () => { params.onReportAdvanced?.(params.groupId); },
  });
}

function checkDoneQueueTarget(params: DeliverReportParams, roster: WorkGroupRosterDoc): { readonly ok: true; readonly expectedHead?: number } | { readonly ok: false; readonly message: string } {
  if (params.recoveredFromLabel || params.kind !== "done") return { ok: true };
  const isFromLead = sameTerminalRef(roster.leadTerminalId, params.resolvedMember.terminalId, params.machineCtx) || sameTerminalRef(roster.leadTerminalId, params.resolvedMember.address, params.machineCtx);
  const validation = validateDoneIssueForRoster(roster, isFromLead, params.summary, params.reportIssueNumber);
  if (!validation.ok) return { ok: false, message: validation.message };
  return validation.advanceFromIssue !== undefined ? { ok: true, expectedHead: validation.advanceFromIssue } : { ok: true };
}

async function deliverQueuedReport(params: DeliverReportParams, entry: WorkGroupInboxEntry, expectedQueueHead: number | undefined): Promise<DeliverReportOutcome> {
  const began = await beginQueuedReportCas(params, expectedQueueHead);
  if (began.status === "not_found") return { ok: false, code: "WORK_GROUP_NOT_FOUND" };
  if (began.status === "already_delivered") return { ok: true, deduplicated: true, deliveredReportSeq: began.deliveredSeq };
  if (began.status === "pending_conflict") {
    return { ok: false, code: "BACKEND_UNAVAILABLE", message: `Queued report advance for #${String(began.pending.completedIssue)} (seq ${String(began.pending.seq)}) is still pending completion.` };
  }
  if (began.status === "queue_mismatch") {
    return { ok: false, code: "INVALID_INPUT", field: "report.issueNumber", message: formatQueueMismatchMessage(expectedQueueHead ?? began.actualHead ?? 0, began.actualHead) };
  }
  await upsertInboxEntryCas(params, entry);
  const queueAdvanced = await sendWake(params, entry, began.leadRef, { completedIssue: began.pending.completedIssue, nextIssue: began.pending.nextIssue, remainingIssues: began.pending.remainingIssues });
  const finalized = await advanceRosterSeqCas(params);
  if (!finalized.found) return { ok: false, code: "WORK_GROUP_NOT_FOUND" };
  return { ok: true, deduplicated: false, deliveredReportSeq: finalized.deliveredSeq, ...(queueAdvanced !== undefined ? { queueAdvanced } : {}) };
}

export async function deliverWorkGroupReport(params: DeliverReportParams): Promise<DeliverReportOutcome> {
  const initialRoster = await readDocOrNull(params.herdrClient, workGroupRosterDocName(params.groupId), (raw) => WorkGroupRosterDocSchema.parse(raw));
  if (initialRoster.value === null) return { ok: false, code: "WORK_GROUP_NOT_FOUND" };
  const entry = buildInboxEntry(params);
  const existing = initialRoster.value.members.find((m) => sameTerminalRef(m.terminalId, params.resolvedMember.terminalId, params.machineCtx) || sameTerminalRef(m.address, params.resolvedMember.address, params.machineCtx));
  if (existing !== undefined && existing.deliveredReportSeq >= params.seq && (params.recoveredFromLabel || !(await hasRecoverablePlaceholder(params, entry)))) {
    return { ok: true, deduplicated: true, deliveredReportSeq: existing.deliveredReportSeq };
  }
  if (!params.recoveredFromLabel && matchesPendingQueueAdvance(initialRoster.value.pendingQueueAdvance, params.resolvedMember, params.seq, params.machineCtx)) {
    return deliverQueuedReport(params, entry, undefined);
  }
  const target = checkDoneQueueTarget(params, initialRoster.value);
  if (!target.ok) return { ok: false, code: "INVALID_INPUT", field: "report.issueNumber", message: target.message };
  if (target.expectedHead !== undefined) return deliverQueuedReport(params, entry, target.expectedHead);
  const inboxOutcome = await upsertInboxEntryCas(params, entry);
  const step = await advanceRosterSeqCas(params);
  if (!step.found) return { ok: false, code: "WORK_GROUP_NOT_FOUND" };
  const shouldWake = step.advanced || inboxOutcome === "upgraded";
  if (shouldWake) await sendWake(params, entry, step.leadRef);
  return { ok: true, deduplicated: !shouldWake, deliveredReportSeq: step.deliveredSeq };
}

export function findMemberRoleFromTerminals(
  terminals: readonly HerdrTerminal[],
  resolvedMember: ResolvedTerminalRef,
): string {
  const hit = terminals.find((t) => t.address === resolvedMember.address);
  return parseRoleLabelOrDefault(hit?.labels["orca.role"]);
}
