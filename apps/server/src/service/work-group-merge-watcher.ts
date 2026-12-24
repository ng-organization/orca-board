import {
  WorkGroupRosterDocSchema,
  workGroupRosterDocName,
  type WorkGroupDocGroupId,
  type WorkGroupMergeTaskRecord,
} from "@orca-board/contract";
import { evaluateMergePollState } from "../adapters/github-merge.ts";
import type { ActiveMergeTaskSummary } from "./board-activity-state.ts";
import { readDocOrNull } from "./work-group-doc-cas.ts";
import {
  backfillMergeTaskDeliveryInDoc,
  claimMergeTaskTerminalInDoc,
  deliverMergeStuckNotice,
  deliverMergeTerminalReport,
  readMergesDoc,
  removeGroupTasksFromMergesDoc,
  saveWaitingTaskInDoc,
  type TerminalMergeStatus,
  type TerminalMergeUpdate,
  type WorkGroupMergeWatcherDeps,
} from "./work-group-merge-doc.ts";

import { leftQueueReasons, observeMergeTask, type MergeObservation } from "./work-group-merge-stuck.ts";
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

  constructor(deps: WorkGroupMergeWatcherDeps) {
    this.deps = deps;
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
      ...(claimed.inboxSeq !== undefined ? { existingInboxSeq: claimed.inboxSeq } : {}),
    });
    const persisted = await backfillMergeTaskDeliveryInDoc(this.deps, claimed.id, delivery.seq, reportedAt);
    const finalized: WorkGroupMergeTaskRecord = persisted ?? { ...claimed, inboxSeq: delivery.seq, reportedAt };
    this.terminalCache.set(claimed.id, finalized);
    this.resolveTaskWaiters(claimed.id, finalized);
    return finalized;
  }

  async finalizeTask(
    task: WorkGroupMergeTaskRecord,
    update: TerminalMergeUpdate,
  ): Promise<WorkGroupMergeTaskRecord | null> {
    this.clearTimer(task.id);
    const claim = await claimMergeTaskTerminalInDoc(this.deps, task.id, update);
    if (claim.kind === "missing") {
      this.clearActiveTask(task.id);
      this.resolveTaskWaiters(task.id, null);
      return null;
    }
    if (claim.kind === "already_final") {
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
        shouldReschedule = await this.evaluateAndAdvanceTask(task);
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

  private async evaluateAndAdvanceTask(task: WorkGroupMergeTaskRecord): Promise<boolean> {
    const inspected = await this.deps.githubMergeAdapter.inspectPullRequestMergeState({
      remote: task.remote,
      pr: task.prNumber,
      retryAttempts: this.deps.mergeConfig.githubRetryAttempts,
      retryBackoffSeconds: this.deps.mergeConfig.githubRetryBackoffSeconds,
    });
    if (this.isClosed()) return false;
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
      await this.finalizeTask(task, {
        status: "ejected", prUrl: poll.url, headCommit: poll.headRefOid, failedChecks: poll.failedChecks,
        reasons: inspected.ok ? leftQueueReasons(task, inspected) : [],
      });
      return false;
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

  private async report(observation: MergeObservation, inspected: InspectPullRequestMergeStateResult): Promise<void> {
    const { task, fresh } = observation;
    if (fresh !== null && inspected.ok) {
      const roster = await readDocOrNull(this.deps.herdrClient, workGroupRosterDocName(task.groupId), (raw) =>
        WorkGroupRosterDocSchema.parse(raw),
      );
      const stillWaiting = (await readMergesDoc(this.deps.herdrClient)).tasks.some((item) => item.id === task.id);
      // Posted before saving: after a crash in between, the same entry id keeps it from being sent twice.
      if (roster.value !== null && stillWaiting) await deliverMergeStuckNotice(this.deps, task, fresh, inspected);
    }
    if (observation.changed) await saveWaitingTaskInDoc(this.deps, task);
  }

  private async keepWaiting(previous: WorkGroupMergeTaskRecord, inspected: InspectPullRequestMergeStateResult): Promise<boolean> {
    const observation = observeMergeTask(previous, inspected, this.deps.mergeConfig.githubRetryAttempts);
    await this.report(observation, inspected);
    const { task } = observation;
    if (this.deps.now().getTime() >= Date.parse(task.deadlineAt)) {
      await this.finalizeTask(task, {
        status: "timed_out",
        prUrl: inspected.ok ? inspected.url : task.prUrl,
        headCommit: inspected.ok ? inspected.headRefOid : task.headCommit,
        failedChecks: inspected.ok ? inspected.failedChecks : task.failedChecks,
        reasons: task.reasons ?? [],
      });
      return false;
    }
    // Callers waiting on the merge get the answer now; polling goes on.
    if (observation.stuck) this.resolveTaskWaiters(task.id, task);
    return true;
  }

  async recoverFromDoc(): Promise<void> {
    if (this.isClosed() || this.deps.herdrClient.getDoc === undefined) return;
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
    await removeGroupTasksFromMergesDoc(this.deps, groupId);
  }

  close(): void {
    this.closed = true;
    for (const handle of this.timers.values()) clearTimeout(handle);
    this.timers.clear();
    if (this.activeWaitingTasks.size > 0) { this.activeWaitingTasks.clear(); this.emitActiveMerges(); }
    for (const taskId of [...this.waiters.keys()]) this.resolveTaskWaiters(taskId, null);
  }
}
