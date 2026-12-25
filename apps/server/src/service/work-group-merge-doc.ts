import { createHash, randomBytes } from "node:crypto";
import {
  WORK_GROUPS_MERGES_DOC_NAME,
  WorkGroupInboxDocSchema,
  WorkGroupMergesDocSchema,
  WorkGroupRosterDocSchema,
  workGroupInboxDocName,
  workGroupRosterDocName,
  type MergeFailedCheck,
  type MergeReason,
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
import type { InspectPullRequestMergeStateResult } from "../adapters/github-merge-rules.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { BoardService } from "./board-service.ts";
import type { ActiveMergeTaskSummary } from "./board-activity-state.ts";
import { casUpdateDoc, readDocOrNull } from "./work-group-doc-cas.ts";
import { MERGE_INBOX_FROM, pruneInboxDoc } from "./work-group-inbox-read.ts";
import { loadFreshMachineLookup, resolveTerminalRef } from "./work-group-terminal-address.ts";
import type { MergeObservation } from "./work-group-merge-stuck.ts";
import { buildMergeInboxLinks, buildMergeSummary, buildStuckSummary } from "./work-group-merge-summary.ts";

const MERGE_INBOX_ROLE = "merge";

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

export interface DeliverMergeReportParams {
  readonly roundKey: string; readonly groupId: WorkGroupDocGroupId; readonly prNumber: number;
  readonly repoSlug: string; readonly prUrl: string; readonly headCommit: string;
  readonly method: WorkGroupMergeMethod; readonly status: TerminalMergeStatus;
  readonly failedChecks: readonly MergeFailedCheck[]; readonly existingInboxSeq?: number;
  readonly reasons?: readonly MergeReason[] | undefined; readonly conflictStatusUnavailable?: boolean | undefined;
  readonly moveNote?: string | undefined;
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

interface MergeNotice {
  readonly entryId: string; readonly groupId: WorkGroupDocGroupId; readonly prNumber: number;
  readonly label: TerminalMergeStatus | "stuck"; readonly summary: string; readonly links: string[];
  readonly existingInboxSeq?: number | undefined;
}

/** Writes one inbox entry and wakes the lead; the same entry id does neither twice. */
async function postMergeNotice(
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

/** A pull request a move took out of the queue and did not send back. */
export async function deliverMoveStuck(
  deps: WorkGroupMergeWatcherDeps,
  params: { readonly entryId: string; readonly groupId: WorkGroupDocGroupId; readonly prNumber: number; readonly prUrl: string; readonly summary: string },
): Promise<void> {
  const roster = await readDocOrNull(deps.herdrClient, workGroupRosterDocName(params.groupId), (raw) => WorkGroupRosterDocSchema.parse(raw));
  if (roster.value === null) return;
  await postMergeNotice(deps, {
    entryId: params.entryId, groupId: params.groupId, prNumber: params.prNumber, label: "stuck",
    summary: params.summary, links: buildMergeInboxLinks(params.prUrl, []),
  });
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

/** Names the commit and what was found, so an entry only stands for the report it was written for. */
function alertEntryId(task: WorkGroupMergeTaskRecord, fresh: NonNullable<MergeObservation["fresh"]>): string {
  const names = fresh.checks.map((check) => check.name).sort((a, b) => a.localeCompare(b));
  const digest = createHash("sha256").update(JSON.stringify(names)).digest("hex").slice(0, 10);
  const kinds = [...(fresh.conflict ? ["conflict"] : []), ...(names.length > 0 ? [`checks-${digest}`] : [])].join("+");
  const head = task.alerts?.headCommit.slice(0, 12) ?? "";
  return `${task.id}:alert:${String(task.alerts?.sequence ?? 0)}:${head}:${kinds}`;
}

/**
 * Reports newly found problems of a merge that is still being waited on, then stores what was learned.
 * Posted before saving: after a crash in between, the same entry id keeps it from being sent twice.
 */
export async function recordMergeObservation(
  deps: WorkGroupMergeWatcherDeps,
  observation: MergeObservation,
  inspected: InspectPullRequestMergeStateResult,
): Promise<void> {
  const { task, fresh } = observation;
  if (fresh !== null && inspected.ok) {
    const roster = await readDocOrNull(deps.herdrClient, workGroupRosterDocName(task.groupId), (raw) => WorkGroupRosterDocSchema.parse(raw));
    const stillWaiting = (await readMergesDoc(deps.herdrClient)).tasks.some((item) => item.id === task.id);
    if (roster.value !== null && stillWaiting) {
      await postMergeNotice(deps, {
        entryId: alertEntryId(task, fresh),
        groupId: task.groupId, prNumber: task.prNumber, label: "stuck",
        summary: buildStuckSummary(task, fresh, inspected), links: buildMergeInboxLinks(task.prUrl, fresh.checks),
      });
    }
  }
  if (observation.changed) await saveWaitingTaskInDoc(deps, task);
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
      if (existingWaiting !== undefined) return { nextDoc: current, shouldWrite: false, result: { task: existingWaiting, reused: true } };
      const samePr = (item: WorkGroupMergeTaskRecord): boolean => item.groupId === task.groupId && item.prNumber === task.prNumber;
      const alerts = tasks.find(samePr)?.alerts;
      const next: WorkGroupMergeTaskRecord = alerts === undefined ? task : { ...task, alerts };
      return { nextDoc: { ...current, tasks: [...tasks.filter((item) => !samePr(item)), next] }, shouldWrite: true, result: { task: next, reused: false } };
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
function saveWaitingTaskInDoc(
  deps: Pick<WorkGroupMergeWatcherDeps, "herdrClient" | "herdrDispatch">,
  task: WorkGroupMergeTaskRecord,
): Promise<undefined> {
  return casUpdateDoc<WorkGroupMergesDoc, undefined>({
    herdrClient: deps.herdrClient, herdrDispatch: deps.herdrDispatch,
    docName: WORK_GROUPS_MERGES_DOC_NAME, parseDoc: (raw) => WorkGroupMergesDocSchema.parse(raw),
    mutate: (current) => {
      const stored = current?.tasks.find((item) => item.id === task.id && item.status === "waiting");
      if (current === null || stored === undefined) return { nextDoc: current, shouldWrite: false, result: undefined };
      // The note of a move is not the poll's to change; it may have been written since this round read the task.
      const next = stored.moveNote === undefined ? task : { ...task, moveNote: stored.moveNote };
      return { nextDoc: { ...current, tasks: current.tasks.map((item) => (item.id === task.id ? next : item)) }, shouldWrite: true, result: undefined };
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
      return { nextDoc: { ...current, tasks: current.tasks.map((item, i) => (i === idx ? claimed : item)) }, shouldWrite: true, result: { kind: "claimed", task: claimed } };
    },
  });
}

/** Writes, or takes away, what a move did to this pull request. */
export function setMergeTaskNoteInDoc(
  deps: Pick<WorkGroupMergeWatcherDeps, "herdrClient" | "herdrDispatch">,
  task: WorkGroupMergeTaskRecord,
  moveNote: string | undefined,
): Promise<WorkGroupMergeTaskRecord> {
  const withNote = (item: WorkGroupMergeTaskRecord): WorkGroupMergeTaskRecord => {
    const next = { ...item };
    delete next.moveNote;
    return moveNote === undefined || moveNote.length === 0 ? next : { ...next, moveNote: moveNote.slice(0, 2000) };
  };
  return casUpdateDoc<WorkGroupMergesDoc, WorkGroupMergeTaskRecord>({
    herdrClient: deps.herdrClient, herdrDispatch: deps.herdrDispatch,
    docName: WORK_GROUPS_MERGES_DOC_NAME, parseDoc: (raw) => WorkGroupMergesDocSchema.parse(raw),
    mutate: (current) => {
      const stored = current?.tasks.find((item) => item.id === task.id);
      if (current === null || stored === undefined) return { nextDoc: current, shouldWrite: false, result: withNote(task) };
      const next = withNote(stored);
      return { nextDoc: { ...current, tasks: current.tasks.map((item) => (item.id === task.id ? next : item)) }, shouldWrite: true, result: next };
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
      return { nextDoc: { ...current, tasks: current.tasks.map((item, i) => (i === idx ? updated : item)) }, shouldWrite: true, result: updated };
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
      return { nextDoc: { ...current, tasks: nextTasks }, shouldWrite: true, result: undefined };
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
      return { nextDoc: { ...current, tasks: nextTasks }, shouldWrite: true, result: undefined };
    },
  });
}
