// Texts and links of merge results: inbox entries, wake messages and the command output.
import type {
  MergeFailedCheck,
  MergeReason,
  MergeWorkGroupOutput,
  WorkGroupMergeMethod,
  WorkGroupMergeStatus,
  WorkGroupMergeTaskRecord,
} from "@orca-board/contract";

const MAX_SUMMARY_LENGTH = 2000;
const MAX_LINK_LENGTH = 512;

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

export function buildMergeSummary(params: {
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

export function buildMergeInboxLinks(prUrl: string, failedChecks: readonly MergeFailedCheck[]): string[] {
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

export interface MergeMoveMetadata {
  readonly movedForward?: boolean | undefined;
  readonly queuePosition?: number | null | undefined;
  readonly movedPrs?: readonly number[] | undefined;
  readonly movedForwardFailed?: boolean | undefined;
  readonly noMergeQueue?: boolean | undefined;
  readonly alreadyRunning?: boolean | undefined;
  readonly jumped?: boolean | undefined;
  readonly moveNote?: string | undefined;
}

function buildMoveNotes(meta: MergeMoveMetadata): string[] {
  if (meta.moveNote !== undefined && meta.moveNote.length > 0) return [meta.moveNote];
  const notes: string[] = [];
  if (meta.noMergeQueue === true) notes.push("no merge queue; merged directly");
  if (meta.jumped === true) {
    notes.push(`jumped to front of the queue (position ${String(meta.queuePosition ?? "?")})`);
  } else if (meta.alreadyRunning === true) {
    notes.push(`already running checks at position ${String(meta.queuePosition ?? "?")}; not moved`);
  } else if (meta.movedForwardFailed === true) {
    notes.push("could not finish moving forward");
  } else if (meta.movedForward === true) {
    const moved = (meta.movedPrs ?? []).map((n) => `#${String(n)}`).join(", ");
    const movedText = moved.length > 0 ? ` (moved ${moved})` : "";
    notes.push(`moved forward to position ${String(meta.queuePosition ?? "?")}${movedText}`);
  }
  return notes;
}

export function applyMoveMetadata(base: MergeWorkGroupOutput, meta: MergeMoveMetadata): MergeWorkGroupOutput {
  const hasMeta = Object.values(meta).some((value) => value !== undefined);
  if (!hasMeta) return base;
  const notes = buildMoveNotes(meta);
  const summary = notes.length > 0 ? `${notes.join("; ")}. ${base.summary}`.slice(0, MAX_SUMMARY_LENGTH) : base.summary;
  return {
    ...base,
    ...(meta.movedForward === undefined ? {} : { movedForward: meta.movedForward }),
    ...(meta.queuePosition === undefined ? {} : { queuePosition: meta.queuePosition }),
    ...(meta.movedPrs === undefined ? {} : { movedPrs: [...meta.movedPrs] }),
    ...(meta.movedForwardFailed === undefined ? {} : { movedForwardFailed: meta.movedForwardFailed }),
    ...(meta.noMergeQueue === undefined ? {} : { noMergeQueue: meta.noMergeQueue }),
    ...(meta.alreadyRunning === undefined ? {} : { alreadyRunning: meta.alreadyRunning }),
    summary,
  };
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

export function buildStuckSummary(
  task: WorkGroupMergeTaskRecord,
  problems: { readonly conflict: boolean; readonly checks: readonly MergeFailedCheck[] },
  where: { readonly baseRefName: string; readonly isInMergeQueue: boolean },
): string {
  const found = [
    ...(problems.conflict ? [`merge conflict with ${where.baseRefName}`] : []),
    ...(problems.checks.length > 0 ? [`required checks failed: ${formatFailedChecksText(problems.checks)}`] : []),
  ].join("; ");
  const outside = task.method === "merge_queue" && !where.isInMergeQueue;
  const queue = !outside ? "" : task.seenInQueue === true ? " Removed from the merge queue." : " Not in the merge queue yet.";
  const summary = `PR #${String(task.prNumber)} (${task.repoSlug}) is stuck: ${found}.${queue} Still watching: ${task.prUrl}`;
  return summary.slice(0, MAX_SUMMARY_LENGTH);
}
