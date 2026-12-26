// 「等合入」那份账（orca-merges 文档）只在这里写。每次都在锁里重读现状，只改这一种写法名下的字段；
// 任务不在了、状态变了、读完以后又送过，都告诉调用的人。手里早先读到的任务不会整份盖回去。
// 字段归谁写见 `MergeTaskChange` 和 `recordSentMerge`。
import { isDeepStrictEqual } from "node:util";
import {
  WORK_GROUPS_MERGES_DOC_NAME,
  WorkGroupMergesDocSchema,
  type MergeFailedCheck,
  type MergeReason,
  type WorkGroupDocGroupId,
  type WorkGroupMergeStatus,
  type WorkGroupMergeTaskRecord,
  type WorkGroupMergesDoc,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { casUpdateDoc, readDocOrNull } from "./work-group-doc-cas.ts";

export interface MergeLedgerDeps {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
}

export type TerminalMergeStatus = Exclude<WorkGroupMergeStatus, "waiting">;

export interface TerminalMergeUpdate {
  readonly status: TerminalMergeStatus; readonly prUrl: string; readonly headCommit: string;
  readonly failedChecks: readonly MergeFailedCheck[]; readonly reasons?: readonly MergeReason[];
}

export type MergeMove = NonNullable<WorkGroupMergesDoc["moves"]>[number];

/** One kind of write to a task that is already in the book, and with it the fields that kind owns. */
export type MergeTaskChange =
  /** A polling round: failedChecks, reasons, alerts, seenInQueue, absentRounds, unreadRounds, conflictStatusUnavailable. */
  | { readonly kind: "observed"; readonly seen: WorkGroupMergeTaskRecord }
  /** What a move did to the pull request: moveNote. */
  | { readonly kind: "move_note"; readonly moveNote: string }
  /**
   * The wait is over: status, prUrl, headCommit, failedChecks, reasons, conflictStatusUnavailable.
   * `unlessSentSince`: the revision the caller's look was based on; refused when something was sent since.
   */
  | { readonly kind: "finished"; readonly update: TerminalMergeUpdate; readonly unlessSentSince?: number }
  /** The result reached the inbox: inboxSeq, reportedAt. */
  | { readonly kind: "reported"; readonly inboxSeq: number; readonly reportedAt: string };

export type MergeTaskWrite =
  | { readonly kind: "missing" }
  /** `task` is as it is in the book now. */
  | { readonly kind: "written" | "status_changed" | "sent_since"; readonly task: WorkGroupMergeTaskRecord };

const MAX_NOTE_LENGTH = 2000;

export async function readMergesDoc(herdrClient: HerdrClientPort): Promise<WorkGroupMergesDoc> {
  const doc = await readDocOrNull(herdrClient, WORK_GROUPS_MERGES_DOC_NAME, (raw) => WorkGroupMergesDocSchema.parse(raw));
  return doc.value ?? { tasks: [] };
}

/** `next: null`: nothing to write. */
function writeDoc<T>(deps: MergeLedgerDeps, mutate: (doc: WorkGroupMergesDoc) => { readonly next: WorkGroupMergesDoc | null; readonly result: T }): Promise<T> {
  return casUpdateDoc<WorkGroupMergesDoc, T>({
    herdrClient: deps.herdrClient, herdrDispatch: deps.herdrDispatch,
    docName: WORK_GROUPS_MERGES_DOC_NAME, parseDoc: (raw) => WorkGroupMergesDocSchema.parse(raw),
    mutate: (current) => {
      const { next, result } = mutate(current ?? { tasks: [] });
      return { nextDoc: next ?? current, shouldWrite: next !== null, result };
    },
  });
}

function nextRevision(doc: WorkGroupMergesDoc): number {
  return (doc.moveRevision ?? 0) + 1;
}

function samePr(left: WorkGroupMergeTaskRecord, right: WorkGroupMergeTaskRecord): boolean {
  return left.groupId === right.groupId && left.prNumber === right.prNumber;
}

/** The wait that goes on after a send: what an earlier send or move said about it no longer holds. */
function adopted(stored: WorkGroupMergeTaskRecord, sent: WorkGroupMergeTaskRecord): WorkGroupMergeTaskRecord {
  const rest = { ...stored, absentRounds: 0 };
  delete rest.moveNote;
  return sent.seenInQueue === true ? { ...rest, seenInQueue: true } : rest;
}

/**
 * A merge that was just sent, or is about to be moved, is waited on. A wait already there for the same
 * commit goes on (clears moveNote and absentRounds; seenInQueue only turns on); otherwise `sent` is the
 * new task and the others of this pull request are dropped. Returns the waits that were dropped.
 * Always writes and counts as a send, so that a round that looked before it cannot end the wait.
 */
export function recordSentMerge(
  deps: MergeLedgerDeps,
  sent: WorkGroupMergeTaskRecord,
): Promise<{ readonly task: WorkGroupMergeTaskRecord; readonly dropped: readonly string[] }> {
  return writeDoc(deps, (doc) => {
    const earlier = doc.tasks.filter((item) => samePr(item, sent));
    const going = earlier.find((item) => item.status === "waiting" && item.headCommit.toLowerCase() === sent.headCommit.toLowerCase());
    const alerts = earlier[0]?.alerts;
    const task = going !== undefined ? adopted(going, sent) : alerts === undefined ? sent : { ...sent, alerts };
    const dropped = earlier.filter((item) => item.status === "waiting" && item.id !== task.id).map((item) => item.id);
    const tasks = [...doc.tasks.filter((item) => !samePr(item, sent)), task];
    return { next: { ...doc, tasks, moveRevision: nextRevision(doc) }, result: { task, dropped } };
  });
}

function observed(stored: WorkGroupMergeTaskRecord, seen: WorkGroupMergeTaskRecord): WorkGroupMergeTaskRecord {
  const { absentRounds, alerts, reasons, seenInQueue, unreadRounds, conflictStatusUnavailable } = seen;
  return {
    ...stored,
    failedChecks: seen.failedChecks,
    ...(absentRounds === undefined ? {} : { absentRounds }),
    ...(alerts === undefined ? {} : { alerts }),
    ...(reasons === undefined ? {} : { reasons }),
    ...(seenInQueue === undefined ? {} : { seenInQueue: stored.seenInQueue === true || seenInQueue }),
    ...(unreadRounds === undefined ? {} : { unreadRounds }),
    ...(conflictStatusUnavailable === undefined ? {} : { conflictStatusUnavailable }),
  };
}

function finished(stored: WorkGroupMergeTaskRecord, update: TerminalMergeUpdate): WorkGroupMergeTaskRecord {
  return {
    ...stored, prUrl: update.prUrl, headCommit: update.headCommit, status: update.status, failedChecks: [...update.failedChecks],
    reasons: [...(update.reasons ?? [])],
    ...(update.status === "merged" ? { conflictStatusUnavailable: false } : {}),
  };
}

function changed(stored: WorkGroupMergeTaskRecord, change: MergeTaskChange): WorkGroupMergeTaskRecord {
  switch (change.kind) {
    case "observed": return observed(stored, change.seen);
    case "move_note": return { ...stored, moveNote: change.moveNote.slice(0, MAX_NOTE_LENGTH) };
    case "finished": return finished(stored, change.update);
    case "reported": return { ...stored, inboxSeq: change.inboxSeq, reportedAt: change.reportedAt };
  }
}

/** Why a change no longer applies to the task as it is now; `null` when it does. */
function refusal(doc: WorkGroupMergesDoc, stored: WorkGroupMergeTaskRecord, change: MergeTaskChange): "status_changed" | "sent_since" | null {
  if ((stored.status === "waiting") === (change.kind === "reported")) return "status_changed";
  if (change.kind !== "finished" || change.unlessSentSince === undefined) return null;
  return (doc.moveRevision ?? 0) === change.unlessSentSince ? null : "sent_since";
}

export function updateMergeTask(deps: MergeLedgerDeps, taskId: string, change: MergeTaskChange): Promise<MergeTaskWrite> {
  return writeDoc<MergeTaskWrite>(deps, (doc) => {
    const stored = doc.tasks.find((item) => item.id === taskId);
    if (stored === undefined) return { next: null, result: { kind: "missing" } };
    const refused = refusal(doc, stored, change);
    if (refused !== null) return { next: null, result: { kind: refused, task: stored } };
    const task = changed(stored, change);
    const next = isDeepStrictEqual(task, stored) ? null : { ...doc, tasks: doc.tasks.map((item) => (item.id === taskId ? task : item)) };
    return { next, result: { kind: "written", task } };
  });
}

/** Takes a group's tasks, or those of one of its pull requests, out of the book. Returns the waits among them. */
export async function removeMergeTasks(deps: MergeLedgerDeps, groupId: WorkGroupDocGroupId, prNumber?: number): Promise<readonly string[]> {
  if (deps.herdrClient.getDoc === undefined || deps.herdrDispatch.setDoc === undefined) return [];
  return writeDoc<readonly string[]>(deps, (doc) => {
    const gone = doc.tasks.filter((item) => item.groupId === groupId && (prNumber === undefined || item.prNumber === prNumber));
    const next = gone.length === 0 ? null : { ...doc, tasks: doc.tasks.filter((item) => !gone.includes(item)) };
    return { next, result: gone.filter((item) => item.status === "waiting").map((item) => item.id) };
  });
}

/** Changes what moves under way have written down; `null`: nothing to change. */
export function changeMergeMoves(deps: MergeLedgerDeps, mutate: (moves: readonly MergeMove[]) => MergeMove[] | null): Promise<undefined> {
  return writeDoc<undefined>(deps, (doc) => {
    const moves = mutate(doc.moves ?? []);
    return { next: moves === null ? null : { ...doc, moves, moveRevision: nextRevision(doc) }, result: undefined };
  });
}

export interface LostMoveNote {
  readonly prNumber: number;
  readonly moveNote: string;
}

/**
 * Atomically marks removed move entries as lost and records their `moveNote` on matching waiting tasks.
 * Entries already marked lost are left alone so a later resend's cleared note is never restored.
 * Returns the pull request numbers whose state in the book is lost.
 */
export function recordMoveLost(
  deps: MergeLedgerDeps,
  moveId: string,
  lost: readonly LostMoveNote[],
): Promise<readonly number[]> {
  return writeDoc<readonly number[]>(deps, (doc) => {
    const current = (doc.moves ?? []).find((item) => item.id === moveId);
    if (current === undefined) return { next: null, result: [] };
    const fresh = lost.filter((entry) =>
      current.entries.some((item) => item.prNumber === entry.prNumber && item.state === "removed"),
    );
    const confirmed = lost
      .filter((entry) =>
        current.entries.some((item) => item.prNumber === entry.prNumber && (item.state === "removed" || item.state === "lost")),
      )
      .map((entry) => entry.prNumber);
    if (fresh.length === 0) return { next: null, result: confirmed };
    const freshNumbers = new Set(fresh.map((entry) => entry.prNumber));
    const notesByPr = new Map(fresh.map((entry) => [entry.prNumber, entry.moveNote.slice(0, MAX_NOTE_LENGTH)]));
    const repo = current.repoSlug.toLowerCase();
    const moves = (doc.moves ?? []).map((item) =>
      item.id !== moveId
        ? item
        : { ...item, entries: item.entries.map((entry) => (freshNumbers.has(entry.prNumber) ? { ...entry, state: "lost" as const } : entry)) },
    );
    const tasks = doc.tasks.map((task) => {
      if (task.status !== "waiting" || task.repoSlug.toLowerCase() !== repo) return task;
      const moveNote = notesByPr.get(task.prNumber);
      return moveNote === undefined ? task : { ...task, moveNote };
    });
    return { next: { ...doc, tasks, moves, moveRevision: nextRevision(doc) }, result: confirmed };
  });
}
