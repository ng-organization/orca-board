import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { runGhRawProcess, type GhRawProcessResult } from "./github-cli-process.ts";
import { parseGithubRemote, resolveGithubCliTimeoutMs, type GithubRepoTarget } from "./github-cli-rules.ts";
import {
  buildDequeuePullRequestArgv,
  buildEnqueuePullRequestArgv,
  buildPrChecksArgv,
  buildPrMergeStateGraphqlArgv,
  buildRequiredChecksArgv,
  classifyInspectGhFailure,
  computeRetryBackoffMs,
  evaluateMergePollState,
  isHeadMismatchError,
  isQueueEntryRunning,
  isRateLimitError,
  normalizeRetryAttempts,
  parseGhPrChecksJson,
  parseGraphqlMergeState,
  planPrMergeCommand,
  resolvePrNumber,
  type ExecutePullRequestMergeResult,
  type GithubMergeParams,
  type InspectPullRequestMergeStateResult,
  type MergeQueueMember,
  type PullRequestMergeStateSnapshot,
  type SendBackOutcome,
} from "./github-merge-rules.ts";
import { findQueuePosition, isGhSuccess, moveForwardInQueue, returnToQueue, type MergeQueueOps } from "./github-merge-move.ts";
import { parseRequiredChecksJson } from "./github-merge-checks.ts";
import { buildCompareArgv, mergeCommitRefusal, parseCompareHasMergeCommit } from "./github-merge-commits.ts";

export { evaluateMergePollState };

const DEFAULT_MOVE_FORWARD_DELAY_MS = 3_000;

const EnqueuePositionResponseSchema = z.object({
  data: z.object({
    enqueuePullRequest: z.object({
      mergeQueueEntry: z.object({
        position: z.number().int().positive().nullish(),
      }).nullish(),
    }).nullish(),
  }).nullish(),
});

type SleepFn = (ms: number) => Promise<void>;
export interface GithubMergeAdapterOptions {
  readonly ghCommand?: string;
  readonly timeoutMs?: number;
  readonly sleep?: SleepFn;
  readonly moveForwardDelayMs?: number;
  readonly rateLimitBackoffMs?: number;
}
export interface GithubMergeAdapter {
  inspectPullRequestMergeState(params: GithubMergeParams): Promise<InspectPullRequestMergeStateResult>;
  executePullRequestMerge(params: GithubMergeParams): Promise<ExecutePullRequestMergeResult>;
}

interface AdapterCtx {
  readonly ghCommand: string;
  readonly timeoutMs: number;
  readonly sleep: SleepFn;
  readonly moveForwardDelayMs: number;
  readonly rateLimitBackoffMs?: number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function runGh(ctx: AdapterCtx, argv: readonly string[]): Promise<GhRawProcessResult> {
  return runGhRawProcess({
    ghCommand: ctx.ghCommand,
    argv,
    timeoutMs: ctx.timeoutMs,
  });
}

function classifyRaw(raw: GhRawProcessResult): ReturnType<typeof classifyInspectGhFailure> {
  return classifyInspectGhFailure({
    exitCode: raw.exitCode,
    stdout: raw.stdout,
    stderr: raw.stderr,
    timedOut: raw.timedOut,
    ...(raw.spawnErrorCode === undefined ? {} : { spawnErrorCode: raw.spawnErrorCode }),
  });
}

async function fillMissingRollupChecks(
  ctx: AdapterCtx,
  target: GithubRepoTarget,
  snapshot: PullRequestMergeStateSnapshot,
): Promise<PullRequestMergeStateSnapshot> {
  const needsFallback = snapshot.rollupMissing && snapshot.state === "OPEN" && !snapshot.isInMergeQueue && snapshot.autoMergeRequest === null;
  if (!needsFallback) return snapshot;
  const checksRaw = await runGh(ctx, buildPrChecksArgv(target, snapshot.prNumber));
  if (checksRaw.timedOut || checksRaw.spawnErrorCode !== undefined) return snapshot;
  const fallbackChecks = parseGhPrChecksJson(checksRaw.stdout);
  return fallbackChecks === null ? snapshot : { ...snapshot, failedChecks: fallbackChecks };
}

async function fillTruncatedChecks(
  ctx: AdapterCtx,
  target: GithubRepoTarget,
  snapshot: PullRequestMergeStateSnapshot,
): Promise<PullRequestMergeStateSnapshot> {
  if (!snapshot.checksTruncated || snapshot.state !== "OPEN") return snapshot;
  const raw = await runGh(ctx, buildRequiredChecksArgv(target, snapshot.prNumber));
  if (raw.timedOut || raw.spawnErrorCode !== undefined) return snapshot;
  const required = parseRequiredChecksJson(raw.stdout);
  return required === null ? snapshot : { ...snapshot, checkResults: required };
}

type InspectAttemptResult =
  | { readonly done: true; readonly result: InspectPullRequestMergeStateResult }
  | { readonly done: false; readonly message: string };

async function runInspectAttempt(
  ctx: AdapterCtx,
  params: GithubMergeParams,
  target: GithubRepoTarget,
  prNumber: number,
  attempt: number,
): Promise<InspectAttemptResult> {
  const raw = await runGh(ctx, buildPrMergeStateGraphqlArgv(target, prNumber));
  if (raw.exitCode !== 0 || raw.timedOut || raw.spawnErrorCode !== undefined) {
    const classified = classifyRaw(raw);
    return classified.transient
      ? { done: false, message: classified.message }
      : { done: true, result: { ok: false, kind: classified.kind, attempts: attempt, message: classified.message } };
  }
  const parsed = parseGraphqlMergeState({ remote: params.remote, repoSlug: target.slug, stdout: raw.stdout });
  if (!parsed.ok) {
    return parsed.transient
      ? { done: false, message: parsed.message }
      : { done: true, result: { ok: false, kind: parsed.kind, attempts: attempt, message: parsed.message } };
  }
  const filled = await fillMissingRollupChecks(ctx, target, parsed.snapshot);
  const snapshot = await fillTruncatedChecks(ctx, target, filled);
  return { done: true, result: { ok: true, ...snapshot } };
}

async function inspectState(ctx: AdapterCtx, params: GithubMergeParams): Promise<InspectPullRequestMergeStateResult> {
  const target = parseGithubRemote(params.remote);
  if (target === null) return { ok: false, kind: "not_on_github", attempts: 0, message: `remote is not a valid GitHub repository: ${params.remote}` };
  const prNumber = resolvePrNumber(params);
  if (prNumber === null) return { ok: false, kind: "failed", attempts: 0, message: "invalid pull request number" };
  const maxAttempts = normalizeRetryAttempts(params.retryAttempts);
  let lastMessage = "GitHub temporarily unavailable";
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const outcome = await runInspectAttempt(ctx, params, target, prNumber, attempt);
    if (outcome.done) return outcome.result;
    lastMessage = outcome.message;
    if (attempt < maxAttempts) await ctx.sleep(computeRetryBackoffMs(attempt, params.retryBackoffSeconds));
  }
  return { ok: false, kind: "transient_unavailable", attempts: maxAttempts, message: lastMessage };
}

function precheckMerge(
  inspected: PullRequestMergeStateSnapshot,
  expectedHeadCommit?: string,
  allowAlreadyQueued?: boolean,
): ExecutePullRequestMergeResult | null {
  if (inspected.state === "MERGED") {
    return { ok: true, outcome: "merged", headRefOid: inspected.headRefOid, message: `pull request #${String(inspected.prNumber)} is already merged` };
  }
  if (inspected.state === "CLOSED") {
    return { ok: false, outcome: "failed", headRefOid: inspected.headRefOid, message: `pull request #${String(inspected.prNumber)} is closed` };
  }
  const expected = expectedHeadCommit?.trim() ?? "";
  if (expected.length > 0 && expected.toLowerCase() !== inspected.headRefOid.trim().toLowerCase()) {
    return { ok: false, outcome: "head_mismatch", headRefOid: inspected.headRefOid, message: `head commit mismatch: expected ${expected}, got ${inspected.headRefOid}` };
  }
  if (inspected.isInMergeQueue && allowAlreadyQueued !== true) {
    return { ok: true, outcome: "already_queued", headRefOid: inspected.headRefOid, usedMergeQueue: true, message: `pull request #${String(inspected.prNumber)} is already in merge queue` };
  }
  if (inspected.autoMergeRequest !== null && allowAlreadyQueued !== true) {
    return { ok: true, outcome: "auto_merge_enabled", headRefOid: inspected.headRefOid, autoMerge: true, usedMergeQueue: inspected.requiresMergeQueue, message: `pull request #${String(inspected.prNumber)} already has auto-merge enabled` };
  }
  return null;
}

/** A branch with merge commits cannot be rebased onto the base, so it is not sent. */
async function refuseMergeCommits(
  ctx: AdapterCtx,
  params: GithubMergeParams,
  inspected: PullRequestMergeStateSnapshot,
  rebases: boolean,
): Promise<ExecutePullRequestMergeResult | null> {
  if (!rebases || inspected.hasMergeCommit === false) return null;
  const { headRefOid, prNumber, baseRefName } = inspected;
  let found: boolean | null = inspected.hasMergeCommit;
  const target = parseGithubRemote(params.remote);
  if (found === null && target !== null) {
    const raw = await runGh(ctx, buildCompareArgv(target, baseRefName, headRefOid));
    found = raw.exitCode === 0 && !raw.timedOut ? parseCompareHasMergeCommit(raw.stdout) : null;
    if (found === null) {
      const message = `cannot read the commits of pull request #${String(prNumber)}, so it was not sent: ${classifyRaw(raw).message}`;
      return { ok: false, outcome: "transient_unavailable", headRefOid, message };
    }
  }
  return found === true
    ? { ok: false, outcome: "merge_commits", headRefOid, message: mergeCommitRefusal(prNumber, baseRefName) }
    : null;
}

async function enqueueWithRateLimitRetry(
  ctx: AdapterCtx,
  params: GithubMergeParams,
  pullRequestId: string,
  jump?: boolean,
  expectedHeadOid?: string,
): Promise<GhRawProcessResult> {
  const argv = buildEnqueuePullRequestArgv(pullRequestId, jump, expectedHeadOid);
  const maxRetries = Math.max(0, normalizeRetryAttempts(params.retryAttempts) - 1);
  let raw = await runGh(ctx, argv);
  for (let retry = 0; retry < maxRetries; retry += 1) {
    if (isGhSuccess(raw) || !isRateLimitError(`${raw.stderr}\n${raw.stdout}`)) return raw;
    const backoffMs = ctx.rateLimitBackoffMs ?? computeRetryBackoffMs(retry + 1, params.retryBackoffSeconds);
    await ctx.sleep(backoffMs);
    raw = await runGh(ctx, argv);
  }
  return raw;
}

function parseEnqueuePosition(stdout: string): number | null {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return null;
  try {
    const raw = parseJson(trimmed, z.unknown());
    const parsed = EnqueuePositionResponseSchema.safeParse(raw);
    return parsed.success ? (parsed.data.data?.enqueuePullRequest?.mergeQueueEntry?.position ?? null) : null;
  } catch (err: unknown) {
    if (err instanceof SyntaxError || err instanceof z.ZodError) return null;
    throw err;
  }
}

function formatQueueJumpConfirmation(running: readonly MergeQueueMember[]): string {
  if (running.length === 0) {
    return "Jumping to the front requires confirmation (confirmJump: true); it may interrupt active merge queue checks.";
  }
  const labels = running.map((entry) => `#${String(entry.prNumber)}`).join(", ");
  return `Jumping to the front requires confirmation (confirmJump: true); it will interrupt and rerun checks for PR ${labels}.`;
}

function withoutQueue(merged: ExecutePullRequestMergeResult): ExecutePullRequestMergeResult {
  const moveNote = merged.outcome === "merged" ? "no merge queue; merged directly" : "no merge queue; auto-merge is on, not merged yet";
  return { ...merged, noMergeQueue: true, moveNote, message: moveNote };
}

async function executeJumpMerge(
  ctx: AdapterCtx,
  params: GithubMergeParams,
  inspected: PullRequestMergeStateSnapshot,
): Promise<ExecutePullRequestMergeResult> {
  if (!inspected.requiresMergeQueue) {
    const merged = await sendStandardMerge(ctx, params, inspected);
    return merged.ok ? withoutQueue(merged) : merged;
  }
  const running = (inspected.mergeQueueEntries ?? []).filter((entry) => entry.prNumber !== inspected.prNumber && isQueueEntryRunning(entry.state));
  if (params.confirmJump !== true) {
    return { ok: false, outcome: "failed", headRefOid: inspected.headRefOid, message: formatQueueJumpConfirmation(running) };
  }
  const refused = await refuseMergeCommits(ctx, params, inspected, inspected.queueMergeMethod === "REBASE");
  if (refused !== null) return refused;
  if (inspected.pullRequestId === undefined) {
    return { ok: false, outcome: "failed", headRefOid: inspected.headRefOid, message: "missing pull request GraphQL id for jump" };
  }
  const raw = await enqueueWithRateLimitRetry(ctx, params, inspected.pullRequestId, true, inspected.headRefOid);
  if (!isGhSuccess(raw)) {
    const stderrText = raw.stderr.trim();
    if (isHeadMismatchError(stderrText)) return { ok: false, outcome: "head_mismatch", headRefOid: inspected.headRefOid, message: stderrText };
    const classified = classifyRaw(raw);
    return { ok: false, outcome: classified.kind, headRefOid: inspected.headRefOid, message: classified.message };
  }
  let position = parseEnqueuePosition(raw.stdout);
  if (position === null) {
    const after = await inspectState(ctx, params);
    if (after.ok) position = findQueuePosition(after, inspected.prNumber);
  }
  const posLabel = position === null ? "position unknown" : `position ${String(position)}`;
  const moveNote = `jumped PR #${String(inspected.prNumber)} to front of the queue (${posLabel})`;
  return {
    ok: true,
    outcome: "queued",
    headRefOid: inspected.headRefOid,
    usedMergeQueue: true,
    jumped: true,
    queuePosition: position,
    moveNote,
    message: moveNote,
  };
}

function queueOps(ctx: AdapterCtx, params: GithubMergeParams): MergeQueueOps {
  return {
    read: (prNumber) => inspectState(ctx, { ...params, pr: prNumber }),
    dequeue: (prId) => runGh(ctx, buildDequeuePullRequestArgv(prId)),
    enqueue: (prId, headCommit) => enqueueWithRateLimitRetry(ctx, params, prId, false, headCommit),
    pause: () => ctx.sleep(ctx.moveForwardDelayMs),
  };
}

async function sendStandardMerge(
  ctx: AdapterCtx,
  params: GithubMergeParams,
  inspected: PullRequestMergeStateSnapshot,
): Promise<ExecutePullRequestMergeResult> {
  const plan = planPrMergeCommand({ snapshot: inspected, ...(params.mergeMethod === undefined ? {} : { mergeMethod: params.mergeMethod }) });
  if (!plan.ok) return { ok: false, outcome: plan.outcome, headRefOid: inspected.headRefOid, message: plan.message };
  const rebases = plan.usedMergeQueue ? inspected.queueMergeMethod === "REBASE" : plan.mergeMethod === "rebase";
  const refused = await refuseMergeCommits(ctx, params, inspected, rebases);
  if (refused !== null) return refused;
  const raw = await runGh(ctx, plan.argv);
  if (isGhSuccess(raw)) {
    return {
      ok: true,
      outcome: plan.successOutcome,
      headRefOid: inspected.headRefOid,
      ...(plan.mergeMethod === undefined ? {} : { mergeMethod: plan.mergeMethod }),
      autoMerge: plan.autoMerge,
      usedMergeQueue: plan.usedMergeQueue,
      message: `gh pr merge succeeded (${plan.successOutcome})`,
    };
  }
  const stderrText = raw.stderr.trim();
  if (isHeadMismatchError(stderrText)) {
    return { ok: false, outcome: "head_mismatch", headRefOid: inspected.headRefOid, message: stderrText };
  }
  const classified = classifyRaw(raw);
  return { ok: false, outcome: classified.kind, headRefOid: inspected.headRefOid, message: classified.message };
}

async function ensureQueuedForMoveForward(
  ctx: AdapterCtx,
  params: GithubMergeParams,
  inspected: PullRequestMergeStateSnapshot,
): Promise<ExecutePullRequestMergeResult | null> {
  if (inspected.autoMergeRequest !== null) {
    const refused = await refuseMergeCommits(ctx, params, inspected, inspected.queueMergeMethod === "REBASE");
    if (refused !== null) return refused;
    const message = `pull request #${String(inspected.prNumber)} already has auto-merge enabled and is not in the merge queue yet; cannot move forward`;
    return {
      ok: true, outcome: "auto_merge_enabled", headRefOid: inspected.headRefOid,
      autoMerge: true, usedMergeQueue: true, movedForward: false, moveNote: message, message,
    };
  }
  const enqueued = await sendStandardMerge(ctx, params, inspected);
  if (!enqueued.ok) return enqueued;
  if (enqueued.outcome === "queued") return null;
  const message = `pull request #${String(inspected.prNumber)} is not in the merge queue yet (auto-merge is on); not moved forward`;
  return { ...enqueued, movedForward: false, moveNote: message, message };
}

async function executeMoveForwardMerge(
  ctx: AdapterCtx,
  params: GithubMergeParams,
  inspected: PullRequestMergeStateSnapshot,
): Promise<ExecutePullRequestMergeResult> {
  if (!inspected.requiresMergeQueue) {
    const merged = await sendStandardMerge(ctx, params, inspected);
    return merged.ok ? withoutQueue(merged) : merged;
  }
  const entry = inspected.mergeQueueEntry;
  if (inspected.isInMergeQueue && entry !== null && isQueueEntryRunning(entry.state)) {
    const pos = entry.position === null ? "?" : String(entry.position);
    const message = `pull request #${String(inspected.prNumber)} is already running checks at position ${pos}; not moved`;
    return {
      ok: true, outcome: "already_queued", headRefOid: inspected.headRefOid, usedMergeQueue: true,
      alreadyRunning: true, movedForward: false, queuePosition: entry.position, movedPrs: [], moveNote: message, message,
    };
  }
  const wasAlreadyQueued = inspected.isInMergeQueue;
  if (!wasAlreadyQueued) {
    const stopped = await ensureQueuedForMoveForward(ctx, params, inspected);
    if (stopped !== null) return stopped;
  }
  const refreshed = await inspectState(ctx, params);
  const report = await moveForwardInQueue(queueOps(ctx, params), refreshed.ok ? refreshed : null, inspected.prNumber, params.moveLog);
  return {
    ok: true,
    outcome: wasAlreadyQueued ? "already_queued" : "queued",
    headRefOid: inspected.headRefOid,
    usedMergeQueue: true,
    ...report,
    message: report.moveNote ?? "",
  };
}

async function executeSendBack(
  ctx: AdapterCtx,
  params: GithubMergeParams,
  inspected: InspectPullRequestMergeStateResult,
  sendBack: NonNullable<GithubMergeParams["sendBack"]>,
): Promise<ExecutePullRequestMergeResult> {
  const answer = (sentBack: SendBackOutcome): ExecutePullRequestMergeResult => ({
    ok: true, outcome: "queued", sentBack, message: `send back: ${sentBack}`,
  });
  // Not there or not allowed will not change by trying again, so it is reported instead of retried for ever.
  if (!inspected.ok) return answer(["not_found", "no_access", "not_on_github"].includes(inspected.kind) ? "lost" : "unreadable");
  if (inspected.state !== "OPEN") return answer("gone");
  if (inspected.isInMergeQueue) return answer("returned");
  // A new commit was pushed meanwhile: that one was never asked to be merged.
  if (sendBack.headCommit !== undefined && sendBack.headCommit.toLowerCase() !== inspected.headRefOid.toLowerCase()) return answer("lost");
  const member = { prId: sendBack.prId, prNumber: inspected.prNumber, ...(sendBack.headCommit === undefined ? {} : { headRefOid: sendBack.headCommit }) };
  const outcome = await returnToQueue(queueOps(ctx, params), member);
  return answer(outcome === "recovered" ? "returned" : outcome);
}

async function executeMerge(ctx: AdapterCtx, params: GithubMergeParams): Promise<ExecutePullRequestMergeResult> {
  const inspected = await inspectState(ctx, params);
  if (params.sendBack !== undefined) return executeSendBack(ctx, params, inspected, params.sendBack);
  if (!inspected.ok) return { ok: false, outcome: inspected.kind, attempts: inspected.attempts, message: inspected.message };
  const allowAlreadyQueued = params.moveForward === true || params.jump === true;
  const early = precheckMerge(inspected, params.expectedHeadCommit, allowAlreadyQueued);
  if (early !== null) {
    if (early.outcome !== "auto_merge_enabled") return early;
    // Auto-merge will send the current head by itself, so it needs the same check.
    const armed = inspected.requiresMergeQueue ? inspected.queueMergeMethod : inspected.autoMergeRequest?.mergeMethod;
    return (await refuseMergeCommits(ctx, params, inspected, armed === "REBASE")) ?? early;
  }
  if (params.jump === true) return executeJumpMerge(ctx, params, inspected);
  if (params.moveForward === true) return executeMoveForwardMerge(ctx, params, inspected);
  return sendStandardMerge(ctx, params, inspected);
}

export function createGithubMergeAdapter(options: GithubMergeAdapterOptions = {}): GithubMergeAdapter {
  const ctx: AdapterCtx = {
    ghCommand: options.ghCommand ?? "gh",
    timeoutMs: resolveGithubCliTimeoutMs(options.timeoutMs),
    sleep: options.sleep ?? defaultSleep,
    moveForwardDelayMs: options.moveForwardDelayMs ?? DEFAULT_MOVE_FORWARD_DELAY_MS,
    ...(options.rateLimitBackoffMs === undefined ? {} : { rateLimitBackoffMs: options.rateLimitBackoffMs }),
  };
  return {
    inspectPullRequestMergeState: (params) => inspectState(ctx, params),
    executePullRequestMerge: (params) => executeMerge(ctx, params),
  };
}
