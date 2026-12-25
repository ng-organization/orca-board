// What one polling round says about a waiting merge: what is wrong now, what to report, what to remember.
import { isDeepStrictEqual } from "node:util";
import type { MergeFailedCheck, MergeReason, WorkGroupMergeTaskRecord } from "@orca-board/contract";
import type { InspectPullRequestMergeStateResult, PullRequestMergeStateSnapshot } from "../adapters/github-merge-rules.ts";
import { advanceAlerts, presentProblems, type PrProblems, type PrReading } from "./pr-alerts.ts";

function readPullRequest(snapshot: PullRequestMergeStateSnapshot): PrReading {
  const conflict = snapshot.mergeable === "UNKNOWN" ? null : snapshot.mergeable === "CONFLICTING";
  return { headCommit: snapshot.headRefOid, conflict, checks: snapshot.checkResults.filter((check) => check.required) };
}

function problemReasons(problems: PrProblems): MergeReason[] {
  return [...(problems.conflict ? ["conflict" as const] : []), ...(problems.checks.length > 0 ? ["checks_failed" as const] : [])];
}

/** Reasons for a pull request that is no longer queued and will not be by itself. */
export function leftQueueReasons(task: WorkGroupMergeTaskRecord, snapshot: PullRequestMergeStateSnapshot): MergeReason[] {
  const left = task.seenInQueue === true ? "removed_from_queue" : "not_queued";
  return [left, ...problemReasons(presentProblems(readPullRequest(snapshot)))];
}

function toFailedCheck({ name, conclusion, url }: MergeFailedCheck): MergeFailedCheck {
  return url === undefined ? { name, conclusion } : { name, conclusion, url };
}

export interface MergeObservation {
  readonly task: WorkGroupMergeTaskRecord;
  readonly changed: boolean;
  /** Problems not reported before; `null` when there is nothing to report. */
  readonly fresh: PrProblems | null;
  /** Something is wrong right now, so a caller waiting on this merge should get an answer. */
  readonly stuck: boolean;
}

/**
 * `unreadLimit`: after that many rounds in a row without a conflict answer (GitHub unreadable or still
 * computing), the task says the status is unavailable.
 */
export function observeMergeTask(
  task: WorkGroupMergeTaskRecord,
  inspected: InspectPullRequestMergeStateResult,
  unreadLimit: number,
): MergeObservation {
  const reading = inspected.ok ? readPullRequest(inspected) : null;
  const known = reading !== null && reading.conflict !== null;
  const unreadRounds = known ? 0 : Math.min((task.unreadRounds ?? 0) + 1, unreadLimit);
  const unread = { unreadRounds, conflictStatusUnavailable: unreadRounds >= unreadLimit };
  if (!inspected.ok || reading === null) {
    const next = { ...task, ...unread };
    return { task: next, changed: !isDeepStrictEqual(next, task), fresh: null, stuck: false };
  }
  const present = presentProblems(reading);
  const { state, fresh } = advanceAlerts(task.alerts, reading);
  // With auto-merge still on the pull request is waiting to get (back) in, so these rounds are not counted.
  const isTempAbsent = !inspected.isInMergeQueue && inspected.autoMergeRequest === null && task.seenInQueue === true && !present.conflict && present.checks.length === 0;
  const absentRounds = inspected.isInMergeQueue ? 0 : isTempAbsent ? (task.absentRounds ?? 0) + 1 : task.absentRounds;
  const next: WorkGroupMergeTaskRecord = {
    ...task,
    ...unread,
    ...(absentRounds === undefined ? {} : { absentRounds }),
    seenInQueue: task.seenInQueue === true || inspected.isInMergeQueue,
    alerts: state,
    reasons: problemReasons(present),
    failedChecks: present.checks.map(toFailedCheck),
  };
  return {
    task: next,
    changed: !isDeepStrictEqual(next, task),
    fresh: state.sequence === (task.alerts?.sequence ?? 0) ? null : fresh,
    stuck: present.conflict || present.checks.length > 0,
  };
}
