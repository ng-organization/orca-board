import {
  WorkGroupRosterDocSchema,
  workGroupRosterDocName,
  type WorkGroupDocGroupId,
  type WorkGroupMergeTaskRecord,
  type WorkGroupMergesDoc,
} from "@orca-board/contract";
import { evaluateMergePollState } from "../adapters/github-merge.ts";
import type { ActiveMergeTaskSummary } from "./board-activity-state.ts";
import { readDocOrNull } from "./work-group-doc-cas.ts";
import { deliverMergeTerminalReport, recordMergeObservation, type WorkGroupMergeWatcherDeps } from "./work-group-merge-doc.ts";
import {
  readMergesDoc,
  removeMergeTasks,
  updateMergeTask,
  type TerminalMergeStatus,
  type TerminalMergeUpdate,
} from "./work-group-merge-ledger.ts";

import { isTakenOut, MergeMoveBook } from "./work-group-merge-move.ts";
import { leftQueueReasons, observeMergeTask } from "./work-group-merge-stuck.ts";
import type { InspectPullRequestMergeStateResult } from "../adapters/github-merge-rules.ts";

export type { WorkGroupMergeWatcherDeps };

export class WorkGroupMergeWatcher {
  private readonly deps: WorkGroupMergeWatcherDeps;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly polling = new Set<string>();
  private readonly waiters = new Map<string, Set<(task: WorkGroupMergeTaskRecord | null) => void>>();
  private readonly terminalCache = new Map<string, WorkGroupMergeTaskRecord>();
  private readonly activeWaitingTasks = new Map<string, ActiveMergeTaskSummary>();
  private closed = false;
  readonly moves: MergeMoveBook;

  constructor(deps: WorkGroupMergeWatcherDeps) {
    this.deps = deps;
    this.moves = new MergeMoveBook(deps);
  }

  private isClosed(): boolean {
    return this.closed;
  }

  private pollIntervalMs(): number {
    return this.deps.mergePollIntervalMs ?? this.deps.mergeConfig.pollIntervalSeconds * 1000;
  }

  private emitActiveMerges(): void {
    this.deps.onActiveMergesChanged?.([...this.activeWaitingTasks.values()]);
  }

  private setActiveTask(task: ActiveMergeTaskSummary): void {
    const prev = this.activeWaitingTasks.get(task.taskId);
    if (prev !== undefined && prev.groupId === task.groupId && prev.prNumber === task.prNumber && prev.position === task.position && prev.enqueuedAt === task.enqueuedAt) return;
    this.activeWaitingTasks.set(task.taskId, task);
    this.emitActiveMerges();
  }

  private clearActiveTask(taskId: string): void {
    if (this.activeWaitingTasks.delete(taskId)) this.emitActiveMerges();
  }

  trackAndPoll(task: WorkGroupMergeTaskRecord): void {
    if (this.isClosed() || task.status !== "waiting") return;
    this.terminalCache.delete(task.id);
    this.setActiveTask({
      taskId: task.id, groupId: task.groupId, prNumber: task.prNumber,
      position: this.activeWaitingTasks.get(task.id)?.position ?? null, enqueuedAt: task.enqueuedAt,
    });
    this.schedulePoll(task.id);
  }

  cancelTask(taskId: string): void {
    const timer = this.timers.get(taskId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.timers.delete(taskId);
    }
    this.terminalCache.delete(taskId);
    this.clearActiveTask(taskId);
    this.resolveTaskWaiters(taskId, null);
  }

  private schedulePoll(taskId: string): void {
    if (this.isClosed() || this.timers.has(taskId) || this.polling.has(taskId)) return;
    const handle = setTimeout(() => {
      this.timers.delete(taskId);
      this.pollTaskOnce(taskId).catch((err: unknown) => {
        this.deps.logger.warn("work_group_merge_poll_unhandled", {
          taskId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, this.pollIntervalMs());
    handle.unref();
    this.timers.set(taskId, handle);
  }

  private resolveTaskWaiters(taskId: string, result: WorkGroupMergeTaskRecord | null): void {
    const listeners = this.waiters.get(taskId);
    if (listeners === undefined) return;
    this.waiters.delete(taskId);
    for (const fn of [...listeners]) fn(result);
  }

  waitForTask(taskId: string, signal?: AbortSignal): Promise<WorkGroupMergeTaskRecord | null> {
    const cached = this.terminalCache.get(taskId);
    if (cached !== undefined) return Promise.resolve(cached);
    if (this.isClosed() || signal?.aborted === true) return Promise.resolve(null);
    return new Promise((resolvePromise) => {
      let set = this.waiters.get(taskId);
      if (set === undefined) {
        set = new Set();
        this.waiters.set(taskId, set);
      }
      const onDone = (task: WorkGroupMergeTaskRecord | null): void => {
        signal?.removeEventListener("abort", onAbort);
        resolvePromise(task);
      };
      const onAbort = (): void => {
        set.delete(onDone);
        if (set.size === 0) this.waiters.delete(taskId);
        resolvePromise(null);
      };
      set.add(onDone);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private clearTimer(taskId: string): void {
    const timer = this.timers.get(taskId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.timers.delete(taskId);
    }
  }

  private async deliverAndBackfill(
    claimed: WorkGroupMergeTaskRecord,
    status: TerminalMergeStatus,
  ): Promise<WorkGroupMergeTaskRecord | null> {
    const rosterDoc = await readDocOrNull(this.deps.herdrClient, workGroupRosterDocName(claimed.groupId), (raw) =>
      WorkGroupRosterDocSchema.parse(raw),
    );
    if (rosterDoc.value === null) {
      this.resolveTaskWaiters(claimed.id, null);
      return null;
    }
    const reportedAt = this.deps.now().toISOString();
    const delivery = await deliverMergeTerminalReport(this.deps, {
      roundKey: claimed.id,
      groupId: claimed.groupId,
      prNumber: claimed.prNumber,
      repoSlug: claimed.repoSlug,
      prUrl: claimed.prUrl,
      headCommit: claimed.headCommit,
      method: claimed.method,
      status,
      failedChecks: claimed.failedChecks,
      reasons: claimed.reasons,
      conflictStatusUnavailable: claimed.conflictStatusUnavailable,
      moveNote: claimed.moveNote,
      ...(claimed.inboxSeq !== undefined ? { existingInboxSeq: claimed.inboxSeq } : {}),
    });
    const persisted = await updateMergeTask(this.deps, claimed.id, { kind: "reported", inboxSeq: delivery.seq, reportedAt });
    const finalized: WorkGroupMergeTaskRecord = persisted.kind === "written" ? persisted.task : { ...claimed, inboxSeq: delivery.seq, reportedAt };
    this.terminalCache.set(claimed.id, finalized);
    this.resolveTaskWaiters(claimed.id, finalized);
    return finalized;
  }

  /**
   * `unlessSentSince`: the revision of the book the judgement was made on. When something was sent since,
   * the task comes back still waiting.
   */
  async finalizeTask(
    task: WorkGroupMergeTaskRecord,
    update: TerminalMergeUpdate,
    unlessSentSince?: number,
  ): Promise<WorkGroupMergeTaskRecord | null> {
    this.clearTimer(task.id);
    const condition = unlessSentSince === undefined ? {} : { unlessSentSince };
    const claim = await updateMergeTask(this.deps, task.id, { kind: "finished", update, ...condition });
    if (claim.kind === "missing") {
      this.clearActiveTask(task.id);
      this.resolveTaskWaiters(task.id, null);
      return null;
    }
    if (claim.kind === "sent_since") return claim.task;
    if (claim.kind === "status_changed") {
      if (claim.task.status !== "waiting") this.clearActiveTask(task.id);
      if (claim.task.reportedAt !== undefined || claim.task.status === "waiting") {
        this.terminalCache.set(claim.task.id, claim.task);
        this.resolveTaskWaiters(claim.task.id, claim.task);
        return claim.task;
      }
      return this.deliverAndBackfill(claim.task, claim.task.status);
    }
    this.clearActiveTask(task.id);
    return this.deliverAndBackfill(claim.task, update.status);
  }

  private async pollTaskOnce(taskId: string): Promise<void> {
    if (this.isClosed() || this.polling.has(taskId)) return;
    this.polling.add(taskId);
    let shouldReschedule = false;
    try {
      const doc = await readMergesDoc(this.deps.herdrClient);
      const task = doc.tasks.find((item) => item.id === taskId);
      if (task === undefined || task.status !== "waiting") {
        this.clearActiveTask(taskId);
        if (task !== undefined) this.terminalCache.set(task.id, task);
        this.resolveTaskWaiters(taskId, task ?? null);
      } else {
        shouldReschedule = await this.evaluateAndAdvanceTask(task, doc.moveRevision);
      }
    } catch (err: unknown) {
      this.deps.logger.warn("work_group_merge_poll_failed", {
        taskId,
        error: err instanceof Error ? err.message : String(err),
      });
      shouldReschedule = true;
    } finally {
      this.polling.delete(taskId);
    }
    if (shouldReschedule && !this.isClosed()) {
      this.schedulePoll(taskId);
    }
  }

  /**
   * Whether this round's look at the queue may show what a move or a send of ours is doing rather than what
   * happened to the pull request. The book was read before the look and is read again after it.
   */
  private movedByUs(task: WorkGroupMergeTaskRecord, inspected: InspectPullRequestMergeStateResult, before: number | undefined, after: WorkGroupMergesDoc): boolean {
    // The target of a move is not judged until the move has written what it did.
    const unqueued = inspected.ok && !inspected.isInMergeQueue;
    if (this.moves.isTarget(task)) return inspected.ok && (inspected.state !== "OPEN" || unqueued);
    return unqueued && inspected.state === "OPEN" && (isTakenOut(after, task) || after.moveRevision !== before);
  }

  private async evaluateAndAdvanceTask(task: WorkGroupMergeTaskRecord, moveRevision: number | undefined): Promise<boolean> {
    const inspected = await this.deps.githubMergeAdapter.inspectPullRequestMergeState({
      remote: task.remote,
      pr: task.prNumber,
      retryAttempts: this.deps.mergeConfig.githubRetryAttempts,
      retryBackoffSeconds: this.deps.mergeConfig.githubRetryBackoffSeconds,
    });
    const book = await readMergesDoc(this.deps.herdrClient);
    if (this.isClosed()) return false;
    if (this.movedByUs(task, inspected, moveRevision, book)) return this.keepUnlessTimedOut(task);
    const poll = evaluateMergePollState(inspected);
    if (poll.verdict === "merged") {
      await this.finalizeTask(task, { status: "merged", prUrl: poll.url, headCommit: poll.headRefOid, failedChecks: [] });
      return false;
    }
    if (poll.verdict === "closed") {
      await this.finalizeTask(task, { status: "closed", prUrl: poll.url, headCommit: poll.headRefOid, failedChecks: inspected.ok ? inspected.failedChecks : [] });
      return false;
    }
    if (poll.verdict === "ejected") {
      const reasons = inspected.ok ? leftQueueReasons(task, inspected) : [];
      const hasProblem = reasons.includes("conflict") || reasons.includes("checks_failed");
      // Manual dequeue/requeue leaves the PR out of the queue briefly; wait one round before treating it as ejected.
      if (inspected.ok && task.seenInQueue === true && !hasProblem && (task.absentRounds ?? 0) < 1) {
        return this.keepWaiting(task, inspected);
      }
      const judged = await this.finalizeTask(task, {
        status: "ejected", prUrl: poll.url, headCommit: poll.headRefOid, failedChecks: poll.failedChecks,
        reasons,
      }, moveRevision ?? 0);
      return judged?.status === "waiting";
    }
    if (poll.verdict === "waiting") {
      this.setActiveTask({
        taskId: task.id, groupId: task.groupId, prNumber: task.prNumber,
        position: poll.mergeQueueEntry?.position ?? null, enqueuedAt: task.enqueuedAt,
      });
    } else {
      this.deps.logger.warn("work_group_merge_poll_transient", { taskId: task.id, reason: poll.reason, message: poll.message });
    }
    return this.keepWaiting(task, inspected);
  }

  private async keepWaiting(previous: WorkGroupMergeTaskRecord, inspected: InspectPullRequestMergeStateResult): Promise<boolean> {
    const observation = observeMergeTask(previous, inspected, this.deps.mergeConfig.githubRetryAttempts);
    await recordMergeObservation(this.deps, observation, inspected);
    const { task } = observation;
    if (!(await this.keepUnlessTimedOut(task, inspected))) return false;
    // Callers waiting on the merge get the answer now; polling goes on.
    if (observation.stuck) await this.answerStuck(task.id);
    return true;
  }

  /** Answered from the book, not from what this round read before it looked. */
  private async answerStuck(taskId: string): Promise<void> {
    const stored = (await readMergesDoc(this.deps.herdrClient)).tasks.find((item) => item.id === taskId);
    if (stored?.status === "waiting") this.resolveTaskWaiters(taskId, stored);
  }

  private async keepUnlessTimedOut(task: WorkGroupMergeTaskRecord, inspected?: InspectPullRequestMergeStateResult): Promise<boolean> {
    if (this.deps.now().getTime() < Date.parse(task.deadlineAt)) return true;
    await this.finalizeTask(task, {
      status: "timed_out",
      prUrl: inspected?.ok === true ? inspected.url : task.prUrl,
      headCommit: inspected?.ok === true ? inspected.headRefOid : task.headCommit,
      failedChecks: inspected?.ok === true ? inspected.failedChecks : task.failedChecks,
      reasons: task.reasons ?? [],
    });
    return false;
  }

  async recoverFromDoc(): Promise<void> {
    if (this.isClosed() || this.deps.herdrClient.getDoc === undefined) return;
    // Not awaited: waiting out a rate limit must not hold up whoever handles the snapshot.
    this.moves.resume().catch((err: unknown) => {
      this.deps.logger.warn("work_group_merge_move_resume_failed", { error: err instanceof Error ? err.message : String(err) });
    });
    try {
      const doc = await readMergesDoc(this.deps.herdrClient);
      for (const task of doc.tasks) {
        if (task.status === "waiting") {
          this.trackAndPoll(task);
        } else if (task.reportedAt === undefined) {
          await this.deliverAndBackfill(task, task.status);
        }
      }
    } catch (err: unknown) {
      this.deps.logger.warn("work_group_merge_recover_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async cleanupGroup(groupId: WorkGroupDocGroupId): Promise<void> {
    const prefix = `merge:${groupId}#`;
    for (const [taskId, handle] of [...this.timers.entries()]) {
      if (taskId.startsWith(prefix)) {
        clearTimeout(handle);
        this.timers.delete(taskId);
      }
    }
    for (const taskId of [...this.waiters.keys()]) {
      if (taskId.startsWith(prefix)) this.resolveTaskWaiters(taskId, null);
    }
    for (const taskId of [...this.terminalCache.keys()]) {
      if (taskId.startsWith(prefix)) this.terminalCache.delete(taskId);
    }
    let removedActive = false;
    for (const taskId of [...this.activeWaitingTasks.keys()]) {
      if (taskId.startsWith(prefix)) { this.activeWaitingTasks.delete(taskId); removedActive = true; }
    }
    if (removedActive) this.emitActiveMerges();
    await removeMergeTasks(this.deps, groupId);
  }

  close(): void {
    this.closed = true;
    this.moves.close();
    for (const handle of this.timers.values()) clearTimeout(handle);
    this.timers.clear();
    if (this.activeWaitingTasks.size > 0) { this.activeWaitingTasks.clear(); this.emitActiveMerges(); }
    for (const taskId of [...this.waiters.keys()]) this.resolveTaskWaiters(taskId, null);
  }
}
