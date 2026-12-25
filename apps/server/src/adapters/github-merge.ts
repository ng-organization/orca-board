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
} from "./github-merge-rules.ts";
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

function isGhSuccess(raw: GhRawProcessResult): boolean {
  return raw.exitCode === 0 && !raw.timedOut && raw.spawnErrorCode === undefined;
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

function findQueuePosition(snapshot: PullRequestMergeStateSnapshot, prNumber: number): number | null {
  const entry = (snapshot.mergeQueueEntries ?? []).find((item) => item.prNumber === prNumber);
  return entry?.position ?? (snapshot.prNumber === prNumber ? snapshot.mergeQueueEntry?.position ?? null : null);
}

async function executeJumpMerge(
  ctx: AdapterCtx,
  params: GithubMergeParams,
  inspected: PullRequestMergeStateSnapshot,
): Promise<ExecutePullRequestMergeResult> {
  if (!inspected.requiresMergeQueue) {
    const merged = await sendStandardMerge(ctx, params, inspected);
    return merged.ok ? { ...merged, noMergeQueue: true, message: `${merged.message} (no merge queue)` } : merged;
  }
  const running = (inspected.mergeQueueEntries ?? []).filter((entry) => isQueueEntryRunning(entry.state));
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
    const classified = classifyRaw(raw);
    return { ok: false, outcome: classified.kind, headRefOid: inspected.headRefOid, message: classified.message };
  }
  let position = parseEnqueuePosition(raw.stdout);
  if (position === null) {
    const after = await inspectState(ctx, params);
    if (after.ok) position = findQueuePosition(after, inspected.prNumber);
  }
  const posLabel = position === null ? "?" : String(position);
  const moveNote = `jumped PR #${String(inspected.prNumber)} to front of the queue (position ${posLabel})`;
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

function candidatesAhead(snapshot: PullRequestMergeStateSnapshot, prNumber: number): MergeQueueMember[] {
  const entries = snapshot.mergeQueueEntries ?? [];
  const targetIdx = entries.findIndex((item) => item.prNumber === prNumber);
  if (targetIdx <= 0) return [];
  return entries.slice(0, targetIdx).filter((item) => !isQueueEntryRunning(item.state));
}

type MoveStepOutcome =
  | { readonly kind: "moved" }
  | { readonly kind: "skipped_running" | "skipped_gone" | "skipped_failed" }
  | { readonly kind: "aborted"; readonly reason: "left_queue" | "head_changed" | "inspect_failed" }
  | { readonly kind: "failed_recovered" | "outside_queue" };

async function recoverCandidateToQueue(
  ctx: AdapterCtx,
  params: GithubMergeParams,
  pullRequestId: string,
): Promise<"failed_recovered" | "outside_queue"> {
  const requeued = await enqueueWithRateLimitRetry(ctx, params, pullRequestId);
  if (isGhSuccess(requeued)) return "failed_recovered";
  const fallback = await enqueueWithRateLimitRetry(ctx, params, pullRequestId);
  return isGhSuccess(fallback) ? "failed_recovered" : "outside_queue";
}

async function moveOneCandidateToTail(
  ctx: AdapterCtx,
  params: GithubMergeParams,
  initialHeadOid: string,
  prNumber: number,
): Promise<MoveStepOutcome> {
  const latest = await inspectState(ctx, params);
  if (!latest.ok) return { kind: "aborted", reason: "inspect_failed" };
  if (!latest.isInMergeQueue) return { kind: "aborted", reason: "left_queue" };
  if (latest.headRefOid.trim().toLowerCase() !== initialHeadOid.trim().toLowerCase()) {
    return { kind: "aborted", reason: "head_changed" };
  }
  const current = (latest.mergeQueueEntries ?? []).find((item) => item.prNumber === prNumber);
  if (current === undefined) return { kind: "skipped_gone" };
  if (isQueueEntryRunning(current.state)) return { kind: "skipped_running" };
  const dequeued = await runGh(ctx, buildDequeuePullRequestArgv(current.prId));
  if (!isGhSuccess(dequeued)) {
    const checkAfter = await inspectState(ctx, params);
    const stillInQueue = checkAfter.ok && (checkAfter.mergeQueueEntries ?? []).some((item) => item.prNumber === prNumber);
    if (stillInQueue) return { kind: "skipped_failed" };
    return { kind: await recoverCandidateToQueue(ctx, params, current.prId) };
  }
  const requeued = await enqueueWithRateLimitRetry(ctx, params, current.prId);
  if (isGhSuccess(requeued)) return { kind: "moved" };
  return { kind: await recoverCandidateToQueue(ctx, params, current.prId) };
}

function formatPrList(nums: readonly number[]): string {
  return nums.map((n) => `#${String(n)}`).join(", ");
}

function buildMoveForwardMessage(params: {
  readonly prNumber: number;
  readonly position: number | null;
  readonly movedPrs: readonly number[];
  readonly recoveredPrs: readonly number[];
  readonly outsideQueuePrs: readonly number[];
  readonly skippedFailedPrs: readonly number[];
  readonly abortedReason: "left_queue" | "head_changed" | "inspect_failed" | null;
}): string {
  const pos = params.position === null ? "?" : String(params.position);
  const issues: string[] = [];
  if (params.outsideQueuePrs.length > 0) {
    issues.push(`${formatPrList(params.outsideQueuePrs)} left outside the queue (re-enqueue failed)`);
  }
  if (params.recoveredPrs.length > 0) {
    issues.push(`re-enqueue failed for ${formatPrList(params.recoveredPrs)}; recovered back in queue`);
  }
  if (params.skippedFailedPrs.length > 0) {
    issues.push(`could not dequeue ${formatPrList(params.skippedFailedPrs)}`);
  }
  if (params.abortedReason === "left_queue") issues.push("target PR left the queue mid-move");
  else if (params.abortedReason === "head_changed") issues.push("target PR head commit changed mid-move");
  else if (params.abortedReason === "inspect_failed") issues.push("could not verify queue state mid-move");
  if (issues.length > 0) {
    return `pull request #${String(params.prNumber)} could not finish moving forward (${issues.join("; ")}), now at position ${pos}`;
  }
  const moved = params.movedPrs.length > 0 ? formatPrList(params.movedPrs) : "none";
  return `pull request #${String(params.prNumber)} moved forward to position ${pos} (moved ${moved})`;
}

interface MoveLoopState {
  readonly movedPrs: number[];
  readonly recoveredPrs: number[];
  readonly outsideQueuePrs: number[];
  readonly skippedFailedPrs: number[];
  abortedReason: "left_queue" | "head_changed" | "inspect_failed" | null;
}

function recordMoveStep(state: MoveLoopState, prNumber: number, step: MoveStepOutcome): "stop" | "sleep" | "continue" {
  switch (step.kind) {
    case "moved": state.movedPrs.push(prNumber); return "sleep";
    case "failed_recovered": state.recoveredPrs.push(prNumber); return "sleep";
    case "outside_queue": state.outsideQueuePrs.push(prNumber); return "stop";
    case "skipped_failed": state.skippedFailedPrs.push(prNumber); return "continue";
    case "aborted": state.abortedReason = step.reason; return "stop";
    case "skipped_gone":
    case "skipped_running": return "continue";
  }
}

async function runMoveForwardLoop(
  ctx: AdapterCtx,
  params: GithubMergeParams,
  initial: PullRequestMergeStateSnapshot,
  wasAlreadyQueued: boolean,
): Promise<ExecutePullRequestMergeResult> {
  const candidates = candidatesAhead(initial, initial.prNumber);
  const state: MoveLoopState = { movedPrs: [], recoveredPrs: [], outsideQueuePrs: [], skippedFailedPrs: [], abortedReason: null };
  for (let idx = 0; idx < candidates.length; idx += 1) {
    const candidate = candidates[idx];
    if (candidate === undefined) continue;
    const step = await moveOneCandidateToTail(ctx, params, initial.headRefOid, candidate.prNumber);
    const action = recordMoveStep(state, candidate.prNumber, step);
    if (action === "stop") break;
    if (action === "sleep" && idx < candidates.length - 1) await ctx.sleep(ctx.moveForwardDelayMs);
  }
  const after = await inspectState(ctx, params);
  const position = after.ok ? findQueuePosition(after, initial.prNumber) : findQueuePosition(initial, initial.prNumber);
  const reenqueueFailed = state.recoveredPrs.length > 0 || state.outsideQueuePrs.length > 0;
  const movedForward = !reenqueueFailed && state.abortedReason === null && state.skippedFailedPrs.length === 0;
  const message = buildMoveForwardMessage({ prNumber: initial.prNumber, position, ...state });
  return {
    ok: true,
    outcome: wasAlreadyQueued ? "already_queued" : "queued",
    headRefOid: initial.headRefOid,
    usedMergeQueue: true,
    movedForward,
    queuePosition: position,
    movedPrs: state.movedPrs,
    ...(reenqueueFailed ? { movedForwardFailed: true } : {}),
    moveNote: message,
    message,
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
  return enqueued.outcome === "queued" ? null : { ...enqueued, movedForward: false };
}

async function executeMoveForwardMerge(
  ctx: AdapterCtx,
  params: GithubMergeParams,
  inspected: PullRequestMergeStateSnapshot,
): Promise<ExecutePullRequestMergeResult> {
  if (!inspected.requiresMergeQueue) {
    const merged = await sendStandardMerge(ctx, params, inspected);
    return merged.ok ? { ...merged, noMergeQueue: true, message: `${merged.message} (no merge queue)` } : merged;
  }
  const entry = inspected.mergeQueueEntry;
  if (inspected.isInMergeQueue && entry !== null && isQueueEntryRunning(entry.state)) {
    const pos = entry.position === null ? "?" : String(entry.position);
    return {
      ok: true, outcome: "already_queued", headRefOid: inspected.headRefOid, usedMergeQueue: true,
      alreadyRunning: true, movedForward: false, queuePosition: entry.position, movedPrs: [],
      message: `pull request #${String(inspected.prNumber)} is already running checks at position ${pos}; not moved`,
    };
  }
  const wasAlreadyQueued = inspected.isInMergeQueue;
  if (!wasAlreadyQueued) {
    const stopped = await ensureQueuedForMoveForward(ctx, params, inspected);
    if (stopped !== null) return stopped;
  }
  const refreshed = await inspectState(ctx, params);
  return runMoveForwardLoop(ctx, params, refreshed.ok ? refreshed : inspected, wasAlreadyQueued);
}

async function executeMerge(ctx: AdapterCtx, params: GithubMergeParams): Promise<ExecutePullRequestMergeResult> {
  const inspected = await inspectState(ctx, params);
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
