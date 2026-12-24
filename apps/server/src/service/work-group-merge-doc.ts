import { randomBytes } from "node:crypto";
import {
  WORK_GROUPS_MERGES_DOC_NAME,
  WorkGroupInboxDocSchema,
  WorkGroupMergesDocSchema,
  WorkGroupRosterDocSchema,
  workGroupInboxDocName,
  workGroupRosterDocName,
  type MergeFailedCheck,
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

function buildMergeSummary(params: {
  readonly prNumber: number; readonly repoSlug: string; readonly prUrl: string;
  readonly headCommit: string; readonly method: WorkGroupMergeMethod;
  readonly status: WorkGroupMergeStatus; readonly failedChecks: readonly MergeFailedCheck[];
}): string {
  const prefix = `PR #${String(params.prNumber)} (${params.repoSlug})`;
  const failedText = formatFailedChecksText(params.failedChecks);
  const failedSuffix = failedText.length > 0 ? ` Failed checks: ${failedText}` : "";
  let raw: string;
  switch (params.status) {
    case "merged": raw = `${prefix} merged (${params.method}, head ${params.headCommit}): ${params.prUrl}`; break;
    case "waiting": raw = `${prefix} waiting for merge completion (${params.method}, head ${params.headCommit}): ${params.prUrl}`; break;
    case "ejected": raw = `${prefix} ejected from merge queue (${params.method}, head ${params.headCommit}).${failedSuffix}`; break;
    case "closed": raw = `${prefix} closed without merging (head ${params.headCommit}).${failedSuffix}`; break;
    case "timed_out": raw = `${prefix} merge wait timed out (head ${params.headCommit}).${failedSuffix}`; break;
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
    summary: buildMergeSummary({
      prNumber: task.prNumber, repoSlug: task.repoSlug, prUrl: task.prUrl, headCommit: task.headCommit,
      method: task.method, status: task.status, failedChecks: task.failedChecks,
    }),
  };
}

export interface DeliverMergeReportParams {
  readonly roundKey: string; readonly groupId: WorkGroupDocGroupId; readonly prNumber: number;
  readonly repoSlug: string; readonly prUrl: string; readonly headCommit: string;
  readonly method: WorkGroupMergeMethod; readonly status: TerminalMergeStatus;
  readonly failedChecks: readonly MergeFailedCheck[]; readonly existingInboxSeq?: number;
}

async function wakeCurrentLeadTerminal(
  deps: WorkGroupMergeWatcherDeps, groupId: WorkGroupDocGroupId, prNumber: number, status: TerminalMergeStatus, summary: string,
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

export async function deliverMergeTerminalReport(
  deps: WorkGroupMergeWatcherDeps,
  params: DeliverMergeReportParams,
): Promise<{ readonly seq: number; readonly summary: string }> {
  const summary = buildMergeSummary(params);
  const links = buildMergeInboxLinks(params.prUrl, params.failedChecks);
  const kind = params.status === "merged" ? "done" : "stuck";
  const nowIso = deps.now().toISOString();
  const entryId = `${params.roundKey}:${params.headCommit.slice(0, 12)}:${params.status}`.slice(0, 180);
  const { value: roster } = await readDocOrNull(deps.herdrClient, workGroupRosterDocName(params.groupId), (raw) => WorkGroupRosterDocSchema.parse(raw));
  const inboxRes = await casUpdateDoc<WorkGroupInboxDoc, { readonly seq: number; readonly inserted: boolean }>({
    herdrClient: deps.herdrClient, herdrDispatch: deps.herdrDispatch,
    docName: workGroupInboxDocName(params.groupId), parseDoc: (raw) => WorkGroupInboxDocSchema.parse(raw),
    mutate: (current) => {
      const base: WorkGroupInboxDoc = current ?? { groupId: params.groupId, entries: [] };
      const existing = base.entries.find(
        (item) => item.id === entryId || (params.existingInboxSeq !== undefined && item.from === MERGE_INBOX_FROM && item.seq === params.existingInboxSeq),
      );
      if (existing !== undefined) return { nextDoc: base, shouldWrite: false, result: { seq: existing.seq, inserted: false } };
      const prevMax = base.entries.reduce((max, item) => (item.from === MERGE_INBOX_FROM && item.seq > max ? item.seq : max), 0);
      const seq = prevMax + 1;
      const entry: WorkGroupInboxEntry = { id: entryId, seq, time: nowIso, from: MERGE_INBOX_FROM, role: MERGE_INBOX_ROLE, kind, summary, links, read: false };
      return { nextDoc: pruneInboxDoc({ ...base, entries: [...base.entries, entry] }, roster), shouldWrite: true, result: { seq, inserted: true } };
    },
  });
  if (inboxRes.inserted) {
    deps.onReportAdvanced(params.groupId);
    if (params.status === "merged" && deps.onMergedIssue !== undefined) {
      await deps.onMergedIssue(params.groupId);
    }
    await wakeCurrentLeadTerminal(deps, params.groupId, params.prNumber, params.status, summary);
  }
  return { seq: inboxRes.seq, summary };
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
      const filtered = tasks.filter((item) => !(item.groupId === task.groupId && item.prNumber === task.prNumber));
      return { nextDoc: { tasks: [...filtered, task] }, shouldWrite: true, result: { task, reused: false } };
    },
  });
}

export type ClaimTerminalResult =
  | { readonly kind: "missing" }
  | { readonly kind: "already_final"; readonly task: WorkGroupMergeTaskRecord }
  | { readonly kind: "claimed"; readonly task: WorkGroupMergeTaskRecord };

export function claimMergeTaskTerminalInDoc(
  deps: Pick<WorkGroupMergeWatcherDeps, "herdrClient" | "herdrDispatch">,
  taskId: string,
  update: { readonly status: TerminalMergeStatus; readonly prUrl: string; readonly headCommit: string; readonly failedChecks: readonly MergeFailedCheck[] },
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
