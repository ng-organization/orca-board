import { randomBytes } from "node:crypto";
import {
  WORK_GROUPS_MERGES_DOC_NAME,
  WorkGroupInboxDocSchema,
  WorkGroupMergesDocSchema,
  WorkGroupRosterDocSchema,
  workGroupInboxDocName,
  workGroupRosterDocName,
  type MergeFailedCheck,
  type MergeReason,
  type MergeWorkGroupOutput,
  type OrchestrationMergeConfig,
  type WorkGroupDocGroupId,
  type WorkGroupInboxDoc,
  type WorkGroupInboxEntry,
  type WorkGroupMergeMethod,
  type WorkGroupMergeStatus,
  type WorkGroupMergeTaskRecord,
  type WorkGroupMergesDoc,
} from "@orca-board/contract";
import type { GithubMergeAdapter } from "../adapters/github-merge.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { BoardService } from "./board-service.ts";
import type { ActiveMergeTaskSummary } from "./board-activity-state.ts";
import { casUpdateDoc, readDocOrNull } from "./work-group-doc-cas.ts";
import { MERGE_INBOX_FROM, pruneInboxDoc } from "./work-group-inbox-read.ts";
import { loadFreshMachineLookup, resolveTerminalRef } from "./work-group-terminal-address.ts";

const MERGE_INBOX_ROLE = "merge";
const MAX_SUMMARY_LENGTH = 2000;
const MAX_LINK_LENGTH = 512;

export type TerminalMergeStatus = Exclude<WorkGroupMergeStatus, "waiting">;

export interface WorkGroupMergeWatcherDeps {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly boardService: BoardService;
  readonly store: StoragePort;
  readonly githubMergeAdapter: GithubMergeAdapter;
  readonly mergeConfig: OrchestrationMergeConfig;
  readonly mergePollIntervalMs?: number;
  readonly logger: ServerLogger;
  readonly now: () => Date;
  readonly onReportAdvanced: (groupId: WorkGroupDocGroupId) => void;
  readonly onActiveMergesChanged?: (tasks: readonly ActiveMergeTaskSummary[]) => void;
  readonly onMergedIssue?: (groupId: WorkGroupDocGroupId) => Promise<void>;
}

export function buildMergeSlotKey(groupId: WorkGroupDocGroupId, prNumber: number): string {
  return `merge:${groupId}#${String(prNumber)}`;
}

export function buildMergeTaskId(groupId: WorkGroupDocGroupId, prNumber: number): string {
  return `${buildMergeSlotKey(groupId, prNumber)}:${randomBytes(4).toString("hex")}`;
}

export function sameHeadCommit(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

function formatFailedChecksText(failedChecks: readonly MergeFailedCheck[]): string {
  if (failedChecks.length === 0) return "";
  return failedChecks
    .map((check) => (check.url !== undefined ? `${check.name} (${check.conclusion}: ${check.url})` : `${check.name} (${check.conclusion})`))
    .join("; ");
}

const UNAVAILABLE_SUFFIX = " conflict status unavailable.";

function leftQueueText(method: WorkGroupMergeMethod, reasons: readonly MergeReason[]): string {
  const conflict = reasons.includes("conflict") ? " with a merge conflict" : "";
  if (!reasons.includes("not_queued")) return `ejected from merge queue${conflict}`;
  return method === "merge_queue" ? `never entered the merge queue${conflict}` : `not merged, auto-merge is off${conflict}`;
}

function buildMergeSummary(params: {
  readonly reasons?: readonly MergeReason[] | undefined; readonly conflictStatusUnavailable?: boolean | undefined;
  readonly prNumber: number; readonly repoSlug: string; readonly prUrl: string;
  readonly headCommit: string; readonly method: WorkGroupMergeMethod;
  readonly status: WorkGroupMergeStatus; readonly failedChecks: readonly MergeFailedCheck[];
}): string {
  const prefix = `PR #${String(params.prNumber)} (${params.repoSlug})`;
  const failedText = formatFailedChecksText(params.failedChecks);
  const reasons = params.reasons ?? [];
  const unavailable = params.conflictStatusUnavailable === true ? UNAVAILABLE_SUFFIX : "";
  const failedSuffix = `${unavailable}${failedText.length > 0 ? ` Failed checks: ${failedText}` : ""}`;
  const conflictSuffix = reasons.includes("conflict") ? " Merge conflict." : "";
  let raw: string;
  switch (params.status) {
    case "merged": raw = `${prefix} merged (${params.method}, head ${params.headCommit}): ${params.prUrl}`; break;
    case "waiting": raw = `${prefix} waiting for merge completion (${params.method}, head ${params.headCommit}): ${params.prUrl}${conflictSuffix}${failedSuffix}`; break;
    case "ejected": raw = `${prefix} ${leftQueueText(params.method, reasons)} (${params.method}, head ${params.headCommit}).${failedSuffix}`; break;
    case "closed": raw = `${prefix} closed without merging (head ${params.headCommit}).${failedSuffix}`; break;
    case "timed_out": raw = `${prefix} merge wait timed out (head ${params.headCommit}).${conflictSuffix}${failedSuffix}`; break;
  }
  return raw.slice(0, MAX_SUMMARY_LENGTH);
}

function buildMergeInboxLinks(prUrl: string, failedChecks: readonly MergeFailedCheck[]): string[] {
  const links: string[] = [];
  const pushUnique = (raw: string | undefined): void => {
    if (raw === undefined) return;
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_LINK_LENGTH || links.includes(trimmed)) return;
    links.push(trimmed);
  };
  pushUnique(prUrl);
  for (const check of failedChecks) pushUnique(check.url);
  return links;
}

export function taskRecordToMergeOutput(task: WorkGroupMergeTaskRecord, enqueued: boolean): MergeWorkGroupOutput {
  return {
    groupId: task.groupId, prNumber: task.prNumber, prUrl: task.prUrl, repoSlug: task.repoSlug,
    headCommit: task.headCommit, method: task.method, status: task.status, enqueued,
    inboxSeq: task.inboxSeq ?? null, failedChecks: [...task.failedChecks],
    reasons: [...(task.reasons ?? [])], conflictStatusUnavailable: task.conflictStatusUnavailable === true,
    summary: buildMergeSummary({
      reasons: task.reasons, conflictStatusUnavailable: task.conflictStatusUnavailable, prNumber: task.prNumber, repoSlug: task.repoSlug, prUrl: task.prUrl, headCommit: task.headCommit,
      method: task.method, status: task.status, failedChecks: task.failedChecks,
    }),
  };
}

export interface DeliverMergeReportParams {
  readonly roundKey: string; readonly groupId: WorkGroupDocGroupId; readonly prNumber: number;
  readonly repoSlug: string; readonly prUrl: string; readonly headCommit: string;
  readonly method: WorkGroupMergeMethod; readonly status: TerminalMergeStatus;
  readonly failedChecks: readonly MergeFailedCheck[]; readonly existingInboxSeq?: number;
  readonly reasons?: readonly MergeReason[] | undefined; readonly conflictStatusUnavailable?: boolean | undefined;
}

async function wakeCurrentLeadTerminal(
  deps: WorkGroupMergeWatcherDeps, groupId: WorkGroupDocGroupId, prNumber: number, status: TerminalMergeStatus | "stuck", summary: string,
): Promise<void> {
  try {
    const rosterDoc = await readDocOrNull(deps.herdrClient, workGroupRosterDocName(groupId), (raw) => WorkGroupRosterDocSchema.parse(raw));
    if (rosterDoc.value === null) return;
    const machineCtx = await loadFreshMachineLookup({
      herdrClient: deps.herdrClient, boardService: deps.boardService, store: deps.store, nowIso: deps.now().toISOString(),
    });
    const leadAddress = resolveTerminalRef(rosterDoc.value.leadTerminalId, machineCtx).address;
    await deps.herdrDispatch.sendToTerminal({ terminal: leadAddress, text: `[${groupId}] merge PR #${String(prNumber)} ${status}: ${summary}` });
  } catch (err: unknown) {
    deps.logger.warn("work_group_merge_wake_lead_failed", { groupId, prNumber, status, error: err instanceof Error ? err.message : String(err) });
  }
}

export interface MergeNotice {
  readonly entryId: string; readonly groupId: WorkGroupDocGroupId; readonly prNumber: number;
  readonly label: TerminalMergeStatus | "stuck"; readonly summary: string; readonly links: string[];
  readonly existingInboxSeq?: number | undefined;
}

/** Writes one inbox entry and wakes the lead; the same entry id does neither twice. */
export async function postMergeNotice(
  deps: WorkGroupMergeWatcherDeps,
  notice: MergeNotice,
): Promise<{ readonly seq: number; readonly inserted: boolean }> {
  const { summary, links } = notice;
  const kind = notice.label === "merged" ? "done" : "stuck";
  const nowIso = deps.now().toISOString();
  const entryId = notice.entryId.slice(0, 180);
  const { value: roster } = await readDocOrNull(deps.herdrClient, workGroupRosterDocName(notice.groupId), (raw) => WorkGroupRosterDocSchema.parse(raw));
  const inboxRes = await casUpdateDoc<WorkGroupInboxDoc, { readonly seq: number; readonly inserted: boolean }>({
    herdrClient: deps.herdrClient, herdrDispatch: deps.herdrDispatch,
    docName: workGroupInboxDocName(notice.groupId), parseDoc: (raw) => WorkGroupInboxDocSchema.parse(raw),
    mutate: (current) => {
      const base: WorkGroupInboxDoc = current ?? { groupId: notice.groupId, entries: [] };
      const existing = base.entries.find(
        (item) => item.id === entryId || (notice.existingInboxSeq !== undefined && item.from === MERGE_INBOX_FROM && item.seq === notice.existingInboxSeq),
      );
      if (existing !== undefined) return { nextDoc: base, shouldWrite: false, result: { seq: existing.seq, inserted: false } };
      const prevMax = base.entries.reduce((max, item) => (item.from === MERGE_INBOX_FROM && item.seq > max ? item.seq : max), 0);
      const seq = prevMax + 1;
      const entry: WorkGroupInboxEntry = { id: entryId, seq, time: nowIso, from: MERGE_INBOX_FROM, role: MERGE_INBOX_ROLE, kind, summary, links, read: false };
      return { nextDoc: pruneInboxDoc({ ...base, entries: [...base.entries, entry] }, roster), shouldWrite: true, result: { seq, inserted: true } };
    },
  });
  if (inboxRes.inserted) {
    deps.onReportAdvanced(notice.groupId);
    if (notice.label === "merged" && deps.onMergedIssue !== undefined) {
      await deps.onMergedIssue(notice.groupId);
    }
    await wakeCurrentLeadTerminal(deps, notice.groupId, notice.prNumber, notice.label, summary);
  }
  return inboxRes;
}

export async function deliverMergeTerminalReport(
  deps: WorkGroupMergeWatcherDeps,
  params: DeliverMergeReportParams,
): Promise<{ readonly seq: number; readonly summary: string }> {
  const summary = buildMergeSummary(params);
  const { seq } = await postMergeNotice(deps, {
    entryId: `${params.roundKey}:${params.headCommit.slice(0, 12)}:${params.status}`,
    groupId: params.groupId, prNumber: params.prNumber, label: params.status, summary,
    links: buildMergeInboxLinks(params.prUrl, params.failedChecks), existingInboxSeq: params.existingInboxSeq,
  });
  return { seq, summary };
}

/** Reports newly found problems of a merge that is still being waited on. */
export async function deliverMergeStuckNotice(
  deps: WorkGroupMergeWatcherDeps,
  task: WorkGroupMergeTaskRecord,
  problems: { readonly conflict: boolean; readonly checks: readonly MergeFailedCheck[] },
  where: { readonly baseRefName: string; readonly isInMergeQueue: boolean },
): Promise<void> {
  const found = [
    ...(problems.conflict ? [`merge conflict with ${where.baseRefName}`] : []),
    ...(problems.checks.length > 0 ? [`required checks failed: ${formatFailedChecksText(problems.checks)}`] : []),
  ].join("; ");
  const outside = task.method === "merge_queue" && !where.isInMergeQueue;
  const queue = !outside ? "" : task.seenInQueue === true ? " Removed from the merge queue." : " Not in the merge queue yet.";
  const summary = `PR #${String(task.prNumber)} (${task.repoSlug}) is stuck: ${found}.${queue} Still watching: ${task.prUrl}`;
  await postMergeNotice(deps, {
    entryId: `${task.id}:alert:${String(task.alerts?.sequence ?? 0)}`,
    groupId: task.groupId, prNumber: task.prNumber, label: "stuck",
    summary: summary.slice(0, MAX_SUMMARY_LENGTH), links: buildMergeInboxLinks(task.prUrl, problems.checks),
  });
}

export async function readMergesDoc(herdrClient: HerdrClientPort): Promise<WorkGroupMergesDoc> {
  const doc = await readDocOrNull(herdrClient, WORK_GROUPS_MERGES_DOC_NAME, (raw) => WorkGroupMergesDocSchema.parse(raw));
  return doc.value ?? { tasks: [] };
}

export function upsertWaitingTaskInDoc(
  deps: Pick<WorkGroupMergeWatcherDeps, "herdrClient" | "herdrDispatch">,
  task: WorkGroupMergeTaskRecord,
): Promise<{ readonly task: WorkGroupMergeTaskRecord; readonly reused: boolean }> {
  return casUpdateDoc<WorkGroupMergesDoc, { readonly task: WorkGroupMergeTaskRecord; readonly reused: boolean }>({
    herdrClient: deps.herdrClient, herdrDispatch: deps.herdrDispatch,
    docName: WORK_GROUPS_MERGES_DOC_NAME, parseDoc: (raw) => WorkGroupMergesDocSchema.parse(raw),
    mutate: (current) => {
      const tasks = current?.tasks ?? [];
      const existingWaiting = tasks.find(
        (item) => item.groupId === task.groupId && item.prNumber === task.prNumber && item.status === "waiting" && sameHeadCommit(item.headCommit, task.headCommit),
      );
      if (existingWaiting !== undefined) return { nextDoc: { tasks }, shouldWrite: false, result: { task: existingWaiting, reused: true } };
      const samePr = (item: WorkGroupMergeTaskRecord): boolean => item.groupId === task.groupId && item.prNumber === task.prNumber;
      const alerts = tasks.find(samePr)?.alerts;
      const next: WorkGroupMergeTaskRecord = alerts === undefined ? task : { ...task, alerts };
      return { nextDoc: { tasks: [...tasks.filter((item) => !samePr(item)), next] }, shouldWrite: true, result: { task: next, reused: false } };
    },
  });
}

export type ClaimTerminalResult =
  | { readonly kind: "missing" }
  | { readonly kind: "already_final"; readonly task: WorkGroupMergeTaskRecord }
  | { readonly kind: "claimed"; readonly task: WorkGroupMergeTaskRecord };

export interface TerminalMergeUpdate {
  readonly status: TerminalMergeStatus; readonly prUrl: string; readonly headCommit: string;
  readonly failedChecks: readonly MergeFailedCheck[]; readonly reasons?: readonly MergeReason[];
}

/** Stores what a polling round learned; a task that is no longer waiting is left alone. */
export function saveWaitingTaskInDoc(
  deps: Pick<WorkGroupMergeWatcherDeps, "herdrClient" | "herdrDispatch">,
  task: WorkGroupMergeTaskRecord,
): Promise<undefined> {
  return casUpdateDoc<WorkGroupMergesDoc, undefined>({
    herdrClient: deps.herdrClient, herdrDispatch: deps.herdrDispatch,
    docName: WORK_GROUPS_MERGES_DOC_NAME, parseDoc: (raw) => WorkGroupMergesDocSchema.parse(raw),
    mutate: (current) => {
      const waiting = current?.tasks.some((item) => item.id === task.id && item.status === "waiting") === true;
      if (current === null || !waiting) return { nextDoc: current, shouldWrite: false, result: undefined };
      return { nextDoc: { tasks: current.tasks.map((item) => (item.id === task.id ? task : item)) }, shouldWrite: true, result: undefined };
    },
  });
}

export function claimMergeTaskTerminalInDoc(
  deps: Pick<WorkGroupMergeWatcherDeps, "herdrClient" | "herdrDispatch">,
  taskId: string,
  update: TerminalMergeUpdate,
): Promise<ClaimTerminalResult> {
  return casUpdateDoc<WorkGroupMergesDoc, ClaimTerminalResult>({
    herdrClient: deps.herdrClient, herdrDispatch: deps.herdrDispatch,
    docName: WORK_GROUPS_MERGES_DOC_NAME, parseDoc: (raw) => WorkGroupMergesDocSchema.parse(raw),
    mutate: (current) => {
      if (current === null) return { nextDoc: null, shouldWrite: false, result: { kind: "missing" } };
      const idx = current.tasks.findIndex((item) => item.id === taskId);
      if (idx < 0) return { nextDoc: current, shouldWrite: false, result: { kind: "missing" } };
      const existing = current.tasks[idx];
      if (existing === undefined) return { nextDoc: current, shouldWrite: false, result: { kind: "missing" } };
      if (existing.status !== "waiting") return { nextDoc: current, shouldWrite: false, result: { kind: "already_final", task: existing } };
      const claimed: WorkGroupMergeTaskRecord = {
        ...existing, prUrl: update.prUrl, headCommit: update.headCommit, status: update.status, failedChecks: [...update.failedChecks],
        reasons: [...(update.reasons ?? [])],
        ...(update.status === "merged" ? { conflictStatusUnavailable: false } : {}),
      };
      return { nextDoc: { tasks: current.tasks.map((item, i) => (i === idx ? claimed : item)) }, shouldWrite: true, result: { kind: "claimed", task: claimed } };
    },
  });
}

export async function backfillMergeTaskDeliveryInDoc(
  deps: Pick<WorkGroupMergeWatcherDeps, "herdrClient" | "herdrDispatch">,
  taskId: string,
  inboxSeq: number,
  reportedAt: string,
): Promise<WorkGroupMergeTaskRecord | null> {
  return casUpdateDoc<WorkGroupMergesDoc, WorkGroupMergeTaskRecord | null>({
    herdrClient: deps.herdrClient, herdrDispatch: deps.herdrDispatch,
    docName: WORK_GROUPS_MERGES_DOC_NAME, parseDoc: (raw) => WorkGroupMergesDocSchema.parse(raw),
    mutate: (current) => {
      if (current === null) return { nextDoc: null, shouldWrite: false, result: null };
      const idx = current.tasks.findIndex((item) => item.id === taskId);
      if (idx < 0) return { nextDoc: current, shouldWrite: false, result: null };
      const existing = current.tasks[idx];
      if (existing === undefined) return { nextDoc: current, shouldWrite: false, result: null };
      const updated: WorkGroupMergeTaskRecord = { ...existing, inboxSeq, reportedAt };
      return { nextDoc: { tasks: current.tasks.map((item, i) => (i === idx ? updated : item)) }, shouldWrite: true, result: updated };
    },
  });
}

export async function removePrTaskFromMergesDoc(
  deps: Pick<WorkGroupMergeWatcherDeps, "herdrClient" | "herdrDispatch">,
  groupId: WorkGroupDocGroupId,
  prNumber: number,
): Promise<void> {
  if (deps.herdrClient.getDoc === undefined || deps.herdrDispatch.setDoc === undefined) return;
  await casUpdateDoc<WorkGroupMergesDoc, undefined>({
    herdrClient: deps.herdrClient, herdrDispatch: deps.herdrDispatch,
    docName: WORK_GROUPS_MERGES_DOC_NAME, parseDoc: (raw) => WorkGroupMergesDocSchema.parse(raw),
    mutate: (current) => {
      if (current === null) return { nextDoc: null, shouldWrite: false, result: undefined };
      const nextTasks = current.tasks.filter((item) => !(item.groupId === groupId && item.prNumber === prNumber));
      if (nextTasks.length === current.tasks.length) return { nextDoc: current, shouldWrite: false, result: undefined };
      return { nextDoc: { tasks: nextTasks }, shouldWrite: true, result: undefined };
    },
  });
}

export async function removeGroupTasksFromMergesDoc(
  deps: Pick<WorkGroupMergeWatcherDeps, "herdrClient" | "herdrDispatch">,
  groupId: WorkGroupDocGroupId,
): Promise<void> {
  if (deps.herdrClient.getDoc === undefined || deps.herdrDispatch.setDoc === undefined) return;
  await casUpdateDoc<WorkGroupMergesDoc, undefined>({
    herdrClient: deps.herdrClient, herdrDispatch: deps.herdrDispatch,
    docName: WORK_GROUPS_MERGES_DOC_NAME, parseDoc: (raw) => WorkGroupMergesDocSchema.parse(raw),
    mutate: (current) => {
      if (current === null) return { nextDoc: null, shouldWrite: false, result: undefined };
      const nextTasks = current.tasks.filter((item) => item.groupId !== groupId);
      if (nextTasks.length === current.tasks.length) return { nextDoc: current, shouldWrite: false, result: undefined };
      return { nextDoc: { tasks: nextTasks }, shouldWrite: true, result: undefined };
    },
  });
}
