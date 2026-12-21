import type {
  MergeFailedCheck,
  WorkGroupDocGroupId,
  WorkGroupMergeTaskRecord,
} from "@orca-board/contract";
import { evaluateMergePollState } from "../adapters/github-merge.ts";
import {
  deliverMergeTerminalReport,
  readMergesDoc,
  removeGroupTasksFromMergesDoc,
  updateMergeTaskInDoc,
  type TerminalMergeStatus,
  type WorkGroupMergeWatcherDeps,
} from "./work-group-merge-doc.ts";

export type { WorkGroupMergeWatcherDeps };

export class WorkGroupMergeWatcher {
  private readonly deps: WorkGroupMergeWatcherDeps;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly polling = new Set<string>();
  private readonly waiters = new Map<string, Set<(task: WorkGroupMergeTaskRecord | null) => void>>();
  private readonly terminalCache = new Map<string, WorkGroupMergeTaskRecord>();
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

  trackAndPoll(task: WorkGroupMergeTaskRecord): void {
    if (this.isClosed() || task.status !== "waiting") return;
    this.terminalCache.delete(task.id);
    this.schedulePoll(task.id);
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

  async finalizeTask(
    task: WorkGroupMergeTaskRecord,
    update: {
      readonly status: TerminalMergeStatus;
      readonly prUrl: string;
      readonly headCommit: string;
      readonly failedChecks: readonly MergeFailedCheck[];
    },
  ): Promise<WorkGroupMergeTaskRecord> {
    const reportedAt = this.deps.now().toISOString();
    const delivery = await deliverMergeTerminalReport(this.deps, {
      groupId: task.groupId,
      prNumber: task.prNumber,
      repoSlug: task.repoSlug,
      prUrl: update.prUrl,
      headCommit: update.headCommit,
      method: task.method,
      status: update.status,
      failedChecks: update.failedChecks,
      ...(task.inboxSeq !== undefined ? { existingInboxSeq: task.inboxSeq } : {}),
    });
    const finalized: WorkGroupMergeTaskRecord = {
      ...task,
      prUrl: update.prUrl,
      headCommit: update.headCommit,
      status: update.status,
      failedChecks: [...update.failedChecks],
      inboxSeq: delivery.seq,
      reportedAt,
    };
    await updateMergeTaskInDoc(this.deps, finalized);
    const timer = this.timers.get(task.id);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.timers.delete(task.id);
    }
    this.terminalCache.set(task.id, finalized);
    this.resolveTaskWaiters(task.id, finalized);
    return finalized;
  }

  private async pollTaskOnce(taskId: string): Promise<void> {
    if (this.isClosed() || this.polling.has(taskId)) return;
    this.polling.add(taskId);
    let shouldReschedule = false;
    try {
      const doc = await readMergesDoc(this.deps.herdrClient);
      const task = doc.tasks.find((item) => item.id === taskId);
      if (task === undefined || task.status !== "waiting") {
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
      await this.finalizeTask(task, { status: "ejected", prUrl: poll.url, headCommit: poll.headRefOid, failedChecks: poll.failedChecks });
      return false;
    }
    if (poll.verdict === "unknown") {
      this.deps.logger.warn("work_group_merge_poll_transient", { taskId: task.id, reason: poll.reason, message: poll.message });
    }
    if (this.deps.now().getTime() >= Date.parse(task.deadlineAt)) {
      await this.finalizeTask(task, {
        status: "timed_out",
        prUrl: inspected.ok ? inspected.url : task.prUrl,
        headCommit: inspected.ok ? inspected.headRefOid : task.headCommit,
        failedChecks: inspected.ok ? inspected.failedChecks : task.failedChecks,
      });
      return false;
    }
    return true;
  }

  async recoverFromDoc(): Promise<void> {
    if (this.isClosed() || this.deps.herdrClient.getDoc === undefined) return;
    try {
      const doc = await readMergesDoc(this.deps.herdrClient);
      for (const task of doc.tasks) {
        if (task.status === "waiting") this.trackAndPoll(task);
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
    await removeGroupTasksFromMergesDoc(this.deps, groupId);
  }

  close(): void {
    this.closed = true;
    for (const handle of this.timers.values()) clearTimeout(handle);
    this.timers.clear();
    for (const taskId of [...this.waiters.keys()]) this.resolveTaskWaiters(taskId, null);
  }
}
