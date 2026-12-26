// 「正在挪」的账：往前排时替谁挪、移出了哪几张、送回没有。记在 orca-merges 文档里，后台重启以后接着送回。
// 只有挪动写账；盯合并的、送合并命令、重启恢复都先读账。
import {
  WORK_GROUPS_MERGES_DOC_NAME,
  WorkGroupMergesDocSchema,
  type WorkGroupDocGroupId,
  type WorkGroupMergesDoc,
} from "@orca-board/contract";
import type { LostPullRequest, MergeMoveLog, MergeQueueMember } from "../adapters/github-merge-rules.ts";
import { casUpdateDoc } from "./work-group-doc-cas.ts";
import { deliverMoveStuck, readMergesDoc, type WorkGroupMergeWatcherDeps } from "./work-group-merge-doc.ts";

type MergeMove = NonNullable<WorkGroupMergesDoc["moves"]>[number];
type MoveEntry = MergeMove["entries"][number];

interface PullRequestRef {
  readonly repoSlug: string;
  readonly prNumber: number;
}
export interface MoveTarget extends PullRequestRef {
  readonly groupId: WorkGroupDocGroupId;
  readonly remote: string;
}
export type MoveAdmission =
  | { readonly ok: true; readonly release: () => void }
  | { readonly ok: false; readonly message: string };
export interface OpenMove {
  readonly log: MergeMoveLog;
  /** Reports what was not sent back and closes the move; one still out stays in the book and is retried. */
  finish(lost: readonly LostPullRequest[]): Promise<void>;
}

function sameRepo(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function movesOf(doc: WorkGroupMergesDoc, repoSlug: string): readonly MergeMove[] {
  return (doc.moves ?? []).filter((move) => sameRepo(move.repoSlug, repoSlug));
}

/** Taken out of the queue by a move and not yet settled: it has not left the queue by anyone else's doing. */
export function isTakenOut(doc: WorkGroupMergesDoc, ref: PullRequestRef): boolean {
  return movesOf(doc, ref.repoSlug).some((move) => move.entries.some((entry) => entry.prNumber === ref.prNumber && entry.state === "removed"));
}

function lostText(targetPr: number, checked: boolean): string {
  const outcome = checked ? "not sent back" : "could not be confirmed back";
  return `removed from the merge queue to move PR #${String(targetPr)} forward and ${outcome}; send it again`;
}

function withEntryState(move: MergeMove, prNumbers: readonly number[], state: MoveEntry["state"]): MergeMove {
  return { ...move, entries: move.entries.map((entry) => (prNumbers.includes(entry.prNumber) ? { ...entry, state } : entry)) };
}

export class MergeMoveBook {
  private readonly deps: WorkGroupMergeWatcherDeps;
  /** Repositories a move or a jump of this process is working on, with its target. One at a time each. */
  private readonly busy = new Map<string, number>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(deps: WorkGroupMergeWatcherDeps) {
    this.deps = deps;
  }

  /**
   * Refuses a request that would cross a move: another reorder in the same repository, or anything about
   * the pull request being moved or taken out.
   */
  async admit(repoSlug: string, prNumber: number, reorder: boolean): Promise<MoveAdmission> {
    const doc = await readMergesDoc(this.deps.herdrClient);
    // No await from here to the claim, so that two requests cannot both get it.
    const repo = repoSlug.toLowerCase();
    const moves = movesOf(doc, repoSlug);
    const involved = this.busy.get(repo) === prNumber || isTakenOut(doc, { repoSlug, prNumber }) || moves.some((move) => move.targetPr === prNumber);
    if (involved || (reorder && (this.busy.has(repo) || moves.length > 0))) {
      if (!this.busy.has(repo)) this.scheduleResume();
      return { ok: false, message: `a move in the merge queue of ${repoSlug} is under way; nothing was done for this request, send it again in a moment` };
    }
    if (!reorder) return { ok: true, release: () => undefined };
    this.busy.set(repo, prNumber);
    return { ok: true, release: () => { this.busy.delete(repo); } };
  }

  isTarget(ref: PullRequestRef): boolean {
    return this.busy.get(ref.repoSlug.toLowerCase()) === ref.prNumber;
  }

  open(target: MoveTarget, queued: () => Promise<void>): OpenMove {
    const startedAt = this.deps.now().toISOString();
    const move: MergeMove = {
      id: `${target.repoSlug}#${String(target.prNumber)}:${startedAt}`,
      groupId: target.groupId, remote: target.remote, repoSlug: target.repoSlug, targetPr: target.prNumber,
      startedAt, entries: [],
    };
    return {
      log: {
        queued,
        removing: (member) => this.recordRemoving(move, member),
        returned: (prNumber) => this.recordReturned(move.id, prNumber),
      },
      finish: (lost) => this.finish(move, lost),
    };
  }

  /** Sends back what a move of an earlier run of the server took out. It does not go on moving. */
  async resume(): Promise<void> {
    if (this.closed) return;
    try {
      for (const entry of (await readMergesDoc(this.deps.herdrClient)).moves ?? []) {
        await this.resumeEntry(entry);
      }
    } catch (err: unknown) {
      this.warn("work_group_merge_move_resume_failed", "", err);
      this.scheduleResume();
    }
  }

  private async resumeEntry({ id, repoSlug, targetPr }: Pick<MergeMove, "id" | "repoSlug" | "targetPr">): Promise<void> {
    const repo = repoSlug.toLowerCase();
    if (this.busy.has(repo)) return;
    this.busy.set(repo, targetPr);
    try {
      // Read again under the claim: the move may have ended in the meantime.
      const move = (await readMergesDoc(this.deps.herdrClient)).moves?.find((item) => item.id === id);
      if (move !== undefined) await this.resumeMove(move);
    } catch (err: unknown) {
      this.warn("work_group_merge_move_resume_failed", id, err);
      this.scheduleResume();
    } finally {
      this.busy.delete(repo);
    }
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
  }

  private async resumeMove(move: MergeMove): Promise<void> {
    const lost: LostPullRequest[] = [];
    for (const entry of move.entries) {
      if (this.closed) return;
      if (entry.state === "returned") continue;
      if (entry.state === "lost") {
        lost.push({ prNumber: entry.prNumber, checked: true });
        continue;
      }
      const res = await this.deps.githubMergeAdapter.executePullRequestMerge({
        remote: move.remote,
        pr: entry.prNumber,
        retryAttempts: this.deps.mergeConfig.githubRetryAttempts,
        retryBackoffSeconds: this.deps.mergeConfig.githubRetryBackoffSeconds,
        sendBack: { prId: entry.prId, ...(entry.headCommit === undefined ? {} : { headCommit: entry.headCommit }) },
      });
      if (res.sentBack === "returned" || res.sentBack === "gone") await this.recordReturned(move.id, entry.prNumber);
      // Anything else than a clear "lost" stays in the book and is tried again.
      else if (res.sentBack === "lost") lost.push({ prNumber: entry.prNumber, checked: true });
    }
    await this.finish(move, lost);
  }

  private async recordRemoving(move: MergeMove, member: MergeQueueMember): ReturnType<MergeMoveLog["removing"]> {
    const entry: MoveEntry = {
      prNumber: member.prNumber, prId: member.prId, state: "removed",
      ...(member.headRefOid === undefined ? {} : { headCommit: member.headRefOid }),
    };
    try {
      await this.change((doc) => {
        const current = doc.moves?.find((item) => item.id === move.id) ?? move;
        const next = { ...current, entries: [...current.entries.filter((item) => item.prNumber !== entry.prNumber), entry] };
        return { ...doc, moves: [...(doc.moves ?? []).filter((item) => item.id !== move.id), next] };
      });
      return { kind: "recorded" };
    } catch (err: unknown) {
      this.warn("work_group_merge_move_record_failed", move.id, err);
      return { kind: "not_recorded" };
    }
  }

  private async recordReturned(moveId: string, prNumber: number): Promise<void> {
    try {
      await this.change((doc) =>
        doc.moves?.some((item) => item.id === moveId) === true
          ? { ...doc, moves: doc.moves.map((item) => (item.id === moveId ? withEntryState(item, [prNumber], "returned") : item)) }
          : null,
      );
    } catch (err: unknown) {
      // It stays "removed"; the retry finds it in the queue.
      this.warn("work_group_merge_move_record_failed", moveId, err);
    }
  }

  private async finish(move: MergeMove, lost: readonly LostPullRequest[]): Promise<void> {
    try {
      if (lost.length > 0) await this.reportLost(move, lost);
      await this.change((doc) => {
        const current = doc.moves?.find((item) => item.id === move.id);
        if (current === undefined || current.entries.some((entry) => entry.state === "removed")) return null;
        return { ...doc, moves: (doc.moves ?? []).filter((item) => item.id !== move.id) };
      });
      if ((await readMergesDoc(this.deps.herdrClient)).moves?.some((item) => item.id === move.id) === true) this.scheduleResume();
    } catch (err: unknown) {
      this.warn("work_group_merge_move_finish_failed", move.id, err);
      this.scheduleResume();
    }
  }

  /**
   * From here on they have left the queue: whoever waits for one of them reports that with the reason,
   * and the group that moved gets told at once.
   */
  private async reportLost(move: MergeMove, lost: readonly LostPullRequest[]): Promise<void> {
    await this.change((doc) => ({
      ...doc,
      moves: (doc.moves ?? []).map((item) => (item.id === move.id ? withEntryState(item, lost.map((pr) => pr.prNumber), "lost") : item)),
      tasks: doc.tasks.map((task) => {
        const hit = lost.find((pr) => pr.prNumber === task.prNumber);
        return hit === undefined || task.status !== "waiting" || !sameRepo(task.repoSlug, move.repoSlug)
          ? task
          : { ...task, moveNote: lostText(move.targetPr, hit.checked) };
      }),
    }));
    for (const { prNumber, checked } of lost) {
      const prUrl = `https://github.com/${move.repoSlug}/pull/${String(prNumber)}`;
      await deliverMoveStuck(this.deps, {
        entryId: `move:${move.id}:${String(prNumber)}`,
        groupId: move.groupId,
        prNumber,
        prUrl,
        summary: `PR #${String(prNumber)} (${move.repoSlug}) is stuck: ${lostText(move.targetPr, checked)}: ${prUrl}`,
      });
    }
  }

  /** `null`: nothing to change. */
  private change(mutate: (doc: WorkGroupMergesDoc) => WorkGroupMergesDoc | null): Promise<undefined> {
    return casUpdateDoc<WorkGroupMergesDoc, undefined>({
      herdrClient: this.deps.herdrClient, herdrDispatch: this.deps.herdrDispatch,
      docName: WORK_GROUPS_MERGES_DOC_NAME, parseDoc: (raw) => WorkGroupMergesDocSchema.parse(raw),
      mutate: (current) => {
        const next = mutate(current ?? { tasks: [] });
        if (next === null) return { nextDoc: current, shouldWrite: false, result: undefined };
        return { nextDoc: { ...next, moveRevision: (current?.moveRevision ?? 0) + 1 }, shouldWrite: true, result: undefined };
      },
    });
  }

  private scheduleResume(): void {
    if (this.closed || this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.resume().catch((err: unknown) => { this.warn("work_group_merge_move_resume_failed", "", err); });
    }, this.deps.mergePollIntervalMs ?? this.deps.mergeConfig.pollIntervalSeconds * 1000);
    this.timer.unref();
  }

  private warn(event: string, moveId: string, err: unknown): void {
    this.deps.logger.warn(event, { moveId, error: err instanceof Error ? err.message : String(err) });
  }
}
