// 往前排：把排在前面、还没开跑的几张移出、马上送回队尾。移出前先记账；做完只照最后读到的队列说话。
import type { GhRawProcessResult } from "./github-cli-process.ts";
import {
  isRateLimitError,
  type ExecutePullRequestMergeResult,
  type InspectPullRequestMergeStateResult,
  type LostPullRequest,
  type MergeMoveLog,
  type MergeQueueMember,
  type PullRequestMergeStateSnapshot,
} from "./github-merge-rules.ts";

export interface MergeQueueOps {
  read(prNumber: number): Promise<InspectPullRequestMergeStateResult>;
  dequeue(prId: string): Promise<GhRawProcessResult>;
  /** Waits out a rate limit for one round of the configured retries. */
  enqueue(prId: string, headCommit?: string): Promise<GhRawProcessResult>;
  pause(): Promise<void>;
}

type QueuedPullRequest = Pick<MergeQueueMember, "prId" | "prNumber" | "headRefOid">;
type Seen = "queued" | "out" | "gone" | "unreadable";
type ReturnOutcome = "returned" | "recovered" | "gone" | "lost" | "unreadable";

export function isGhSuccess(raw: GhRawProcessResult): boolean {
  return raw.exitCode === 0 && !raw.timedOut && raw.spawnErrorCode === undefined;
}

async function look(ops: MergeQueueOps, prNumber: number): Promise<Seen> {
  const read = await ops.read(prNumber);
  if (!read.ok) return "unreadable";
  if (read.state !== "OPEN") return "gone";
  return read.isInMergeQueue ? "queued" : "out";
}

/** `recovered`: the first try left it outside and a second one put it back. */
export async function returnToQueue(ops: MergeQueueOps, member: QueuedPullRequest): Promise<ReturnOutcome> {
  const first = await ops.enqueue(member.prId, member.headRefOid);
  if (isGhSuccess(first)) return "returned";
  // A failed answer does not mean it failed: a timeout or a 502 can come after GitHub did it.
  const seen = await look(ops, member.prNumber);
  if (seen === "queued") return "returned";
  if (seen === "gone") return "gone";
  // The rate limit has had its one round of waiting.
  if (isRateLimitError(`${first.stderr}\n${first.stdout}`)) return seen === "unreadable" ? "unreadable" : "lost";
  const second = await ops.enqueue(member.prId, member.headRefOid);
  if (isGhSuccess(second)) return "recovered";
  const again = await look(ops, member.prNumber);
  if (again === "queued") return "recovered";
  if (again === "gone") return "gone";
  return again === "unreadable" ? "unreadable" : "lost";
}

interface Moves {
  readonly moved: number[];
  readonly recovered: number[];
  readonly lost: LostPullRequest[];
  stuckAt: number | null;
  stopped: "left_queue" | "head_changed" | "inspect_failed" | "not_recorded" | null;
}

/** After a dequeue that answered with an error: `null` when it was taken out all the same, or may have been. */
async function stillThere(ops: MergeQueueOps, prNumber: number): Promise<"queued" | "gone" | null> {
  const seen = await look(ops, prNumber);
  return seen === "queued" || seen === "gone" ? seen : null;
}

function queuedCandidateAhead(
  entries: readonly MergeQueueMember[],
  targetPr: number,
  prNumber: number,
): MergeQueueMember | undefined {
  const targetIdx = entries.findIndex((item) => item.prNumber === targetPr);
  const currentIdx = entries.findIndex((item) => item.prNumber === prNumber);
  if (currentIdx < 0 || (targetIdx >= 0 && currentIdx >= targetIdx)) return undefined;
  const current = entries[currentIdx];
  return current?.state === "QUEUED" ? current : undefined;
}

/** `true` when the loop may go on to the next one. */
async function moveOne(
  ops: MergeQueueOps,
  target: PullRequestMergeStateSnapshot,
  prNumber: number,
  moves: Moves,
  log: MergeMoveLog | undefined,
): Promise<boolean> {
  const latest = await ops.read(target.prNumber);
  if (!latest.ok) moves.stopped = "inspect_failed";
  else if (!latest.isInMergeQueue) moves.stopped = "left_queue";
  else if (latest.headRefOid.trim().toLowerCase() !== target.headRefOid.trim().toLowerCase()) moves.stopped = "head_changed";
  if (!latest.ok || moves.stopped !== null) return false;
  const current = queuedCandidateAhead(latest.mergeQueueEntries ?? [], target.prNumber, prNumber);
  if (current === undefined) return true;
  if (log !== undefined && (await log.removing(current)).kind === "not_recorded") {
    moves.stopped = "not_recorded";
    return false;
  }
  const notTaken = isGhSuccess(await ops.dequeue(current.prId)) ? null : await stillThere(ops, prNumber);
  if (notTaken !== null) {
    await log?.returned(prNumber);
    if (notTaken === "gone") return true;
    moves.stuckAt = prNumber;
    return false;
  }
  const outcome = await returnToQueue(ops, current);
  if (outcome === "lost" || outcome === "unreadable") {
    moves.lost.push({ prNumber, checked: outcome === "lost" });
    return false;
  }
  await log?.returned(prNumber);
  if (outcome === "returned") moves.moved.push(prNumber);
  if (outcome === "recovered") moves.recovered.push(prNumber);
  return true;
}

function formatPrList(nums: readonly number[]): string {
  return nums.map((n) => `#${String(n)}`).join(", ");
}

const STOPPED_TEXT = {
  left_queue: "target PR left the queue mid-move",
  head_changed: "target PR head commit changed mid-move",
  inspect_failed: "could not verify queue state mid-move",
  not_recorded: "could not record the move, so nothing more was removed",
} as const;

function problemsOf(moves: Moves): string[] {
  const outside = moves.lost.filter((item) => item.checked).map((item) => item.prNumber);
  const unknown = moves.lost.filter((item) => !item.checked).map((item) => item.prNumber);
  return [
    ...(outside.length > 0 ? [`${formatPrList(outside)} left outside the queue (re-enqueue failed)`] : []),
    ...(unknown.length > 0 ? [`re-enqueue failed for ${formatPrList(unknown)} and the queue could not be read`] : []),
    ...(moves.recovered.length > 0 ? [`re-enqueue failed for ${formatPrList(moves.recovered)}; recovered back in queue`] : []),
    ...(moves.stuckAt === null ? [] : [`could not dequeue ${formatPrList([moves.stuckAt])}, stopped there`]),
    ...(moves.stopped === null ? [] : [STOPPED_TEXT[moves.stopped]]),
  ];
}

export function findQueuePosition(snapshot: PullRequestMergeStateSnapshot, prNumber: number): number | null {
  const entry = (snapshot.mergeQueueEntries ?? []).find((item) => item.prNumber === prNumber);
  return entry?.position ?? (snapshot.prNumber === prNumber ? snapshot.mergeQueueEntry?.position ?? null : null);
}

function moveNoteText(prNumber: number, moves: Moves, problems: readonly string[], position: number | null, movedForward: boolean): string {
  const head = `pull request #${String(prNumber)}`;
  const where = position === null ? "position unknown" : `position ${String(position)}`;
  const moved = moves.moved.length > 0 ? ` (moved ${formatPrList(moves.moved)})` : "";
  if (problems.length > 0) return `${head} could not finish moving forward (${problems.join("; ")}), now at ${where}`;
  if (movedForward) return `${head} moved forward to ${where}${moved}`;
  if (position === null) return `${head} is no longer listed in the merge queue${moved}`;
  const why = moves.moved.length === 0 ? "nothing queued ahead of it was moved" : `not every moved one is behind it${moved}`;
  return `${head} was not moved forward: ${why}, ${where}`;
}

/** What the last look at the queue shows; nothing is said that it does not show. */
async function reportMove(
  ops: MergeQueueOps,
  prNumber: number,
  moves: Moves,
  log: MergeMoveLog | undefined,
): Promise<Pick<ExecutePullRequestMergeResult, "movedForward" | "movedForwardFailed" | "movedPrs" | "lostPrs" | "queuePosition" | "moveNote">> {
  const after = await ops.read(prNumber);
  const entries = after.ok ? after.mergeQueueEntries ?? [] : [];
  for (const item of [...moves.lost]) {
    if (!entries.some((entry) => entry.prNumber === item.prNumber)) continue;
    moves.lost.splice(moves.lost.indexOf(item), 1);
    moves.recovered.push(item.prNumber);
    await log?.returned(item.prNumber);
  }
  const position = after.ok ? findQueuePosition(after, prNumber) : null;
  // A moved one that is no longer listed has merged or left; one still listed has to be behind.
  const behind = position !== null && moves.moved.every((n) => (entries.find((entry) => entry.prNumber === n)?.position ?? Infinity) > position);
  const problems = [...problemsOf(moves), ...(after.ok ? [] : ["could not read the queue after moving"])];
  const movedForward = problems.length === 0 && behind && moves.moved.length > 0;
  return {
    movedForward,
    ...(moves.recovered.length > 0 || moves.lost.length > 0 ? { movedForwardFailed: true } : {}),
    movedPrs: moves.moved,
    ...(moves.lost.length > 0 ? { lostPrs: moves.lost } : {}),
    queuePosition: position,
    moveNote: moveNoteText(prNumber, moves, problems, position, movedForward),
  };
}

export async function moveForwardInQueue(
  ops: MergeQueueOps,
  target: PullRequestMergeStateSnapshot | null,
  prNumber: number,
  log: MergeMoveLog | undefined,
): Promise<Awaited<ReturnType<typeof reportMove>>> {
  const moves: Moves = { moved: [], recovered: [], lost: [], stuckAt: null, stopped: target === null ? "inspect_failed" : null };
  await log?.queued();
  const entries = target?.mergeQueueEntries ?? [];
  const ahead = entries.slice(0, Math.max(0, entries.findIndex((item) => item.prNumber === prNumber))).filter((item) => item.state === "QUEUED");
  for (const [idx, candidate] of ahead.entries()) {
    if (target === null) break;
    const before = moves.moved.length + moves.recovered.length;
    if (!(await moveOne(ops, target, candidate.prNumber, moves, log))) break;
    if (moves.moved.length + moves.recovered.length > before && idx < ahead.length - 1) await ops.pause();
  }
  return reportMove(ops, prNumber, moves, log);
}
