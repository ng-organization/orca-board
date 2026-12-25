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
const DEFAULT_RATE_LIMIT_BACKOFF_MS = 10_000;
const MAX_RATE_LIMIT_RETRIES = 2;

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
  readonly rateLimitBackoffMs: number;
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
  if (inspected.autoMergeRequest !== null) {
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
  pullRequestId: string,
  jump?: boolean,
): Promise<GhRawProcessResult> {
  const argv = buildEnqueuePullRequestArgv(pullRequestId, jump);
  let raw = await runGh(ctx, argv);
  for (let retry = 0; retry < MAX_RATE_LIMIT_RETRIES; retry += 1) {
    if (isGhSuccess(raw) || !isRateLimitError(`${raw.stderr}\n${raw.stdout}`)) return raw;
    await ctx.sleep(ctx.rateLimitBackoffMs);
    raw = await runGh(ctx, argv);
  }
  return raw;
}

function formatQueueJumpConfirmation(running: readonly MergeQueueMember[]): string {
  if (running.length === 0) {
    return "Jumping to the front requires confirmation (confirmJump: true); it may interrupt active merge queue checks.";
  }
  const labels = running.map((entry) => `#${String(entry.prNumber)}`).join(", ");
  return `Jumping to the front requires confirmation (confirmJump: true); it will interrupt and rerun checks for PR ${labels}.`;
}

async function executeJumpMerge(
  ctx: AdapterCtx,
  inspected: PullRequestMergeStateSnapshot,
  confirmJump?: boolean,
): Promise<ExecutePullRequestMergeResult> {
  const running = (inspected.mergeQueueEntries ?? []).filter((entry) => isQueueEntryRunning(entry.state));
  if (confirmJump !== true) {
    return { ok: false, outcome: "failed", headRefOid: inspected.headRefOid, message: formatQueueJumpConfirmation(running) };
  }
  if (inspected.pullRequestId === undefined) {
    return { ok: false, outcome: "failed", headRefOid: inspected.headRefOid, message: "missing pull request GraphQL id for jump" };
  }
  const raw = await enqueueWithRateLimitRetry(ctx, inspected.pullRequestId, true);
  if (!isGhSuccess(raw)) {
    const classified = classifyRaw(raw);
    return { ok: false, outcome: classified.kind, headRefOid: inspected.headRefOid, message: classified.message };
  }
  return {
    ok: true,
    outcome: "queued",
    headRefOid: inspected.headRefOid,
    usedMergeQueue: true,
    queuePosition: 1,
    message: `jumped pull request #${String(inspected.prNumber)} to position 1`,
  };
}

function findQueuePosition(snapshot: PullRequestMergeStateSnapshot, prNumber: number): number | null {
  const entry = (snapshot.mergeQueueEntries ?? []).find((item) => item.prNumber === prNumber);
  return entry?.position ?? (snapshot.prNumber === prNumber ? snapshot.mergeQueueEntry?.position ?? null : null);
}

function candidatesAhead(snapshot: PullRequestMergeStateSnapshot, prNumber: number): MergeQueueMember[] {
  const entries = snapshot.mergeQueueEntries ?? [];
  const targetIdx = entries.findIndex((item) => item.prNumber === prNumber);
  if (targetIdx <= 0) return [];
  return entries.slice(0, targetIdx).filter((item) => !isQueueEntryRunning(item.state));
}

async function moveOneCandidateToTail(
  ctx: AdapterCtx,
  params: GithubMergeParams,
  prNumber: number,
): Promise<"moved" | "skipped" | "failed_recovered" | "failed"> {
  const latest = await inspectState(ctx, params);
  if (!latest.ok) return "skipped";
  const current = (latest.mergeQueueEntries ?? []).find((item) => item.prNumber === prNumber);
  if (current === undefined || isQueueEntryRunning(current.state)) return "skipped";
  const dequeued = await runGh(ctx, buildDequeuePullRequestArgv(current.prId));
  if (!isGhSuccess(dequeued)) return "skipped";
  const requeued = await enqueueWithRateLimitRetry(ctx, current.prId);
  if (isGhSuccess(requeued)) return "moved";
  // Fallback re-enqueue so a PR is never left outside the queue silently.
  const fallback = await enqueueWithRateLimitRetry(ctx, current.prId);
  return isGhSuccess(fallback) ? "failed_recovered" : "failed";
}

function buildMoveForwardMessage(params: {
  readonly prNumber: number;
  readonly position: number | null;
  readonly movedPrs: readonly number[];
  readonly failedPrs: readonly number[];
}): string {
  const pos = params.position === null ? "?" : String(params.position);
  if (params.failedPrs.length > 0) {
    const failed = params.failedPrs.map((n) => `#${String(n)}`).join(", ");
    return `pull request #${String(params.prNumber)} could not finish moving forward (re-enqueue failed for ${failed}; fallback sent to tail), now at position ${pos}`;
  }
  const moved = params.movedPrs.length > 0 ? params.movedPrs.map((n) => `#${String(n)}`).join(", ") : "none";
  return `pull request #${String(params.prNumber)} moved forward to position ${pos} (moved ${moved})`;
}

async function runMoveForwardLoop(
  ctx: AdapterCtx,
  params: GithubMergeParams,
  initial: PullRequestMergeStateSnapshot,
  wasAlreadyQueued: boolean,
): Promise<ExecutePullRequestMergeResult> {
  const candidates = candidatesAhead(initial, initial.prNumber);
  const movedPrs: number[] = [];
  const failedPrs: number[] = [];
  for (let idx = 0; idx < candidates.length; idx += 1) {
    const candidate = candidates[idx];
    if (candidate === undefined) continue;
    const step = await moveOneCandidateToTail(ctx, params, candidate.prNumber);
    if (step === "moved") movedPrs.push(candidate.prNumber);
    else if (step === "failed_recovered" || step === "failed") failedPrs.push(candidate.prNumber);
    if (step !== "skipped" && idx < candidates.length - 1) await ctx.sleep(ctx.moveForwardDelayMs);
  }
  const after = await inspectState(ctx, params);
  const position = after.ok ? findQueuePosition(after, initial.prNumber) : findQueuePosition(initial, initial.prNumber);
  const failed = failedPrs.length > 0;
  return {
    ok: true,
    outcome: wasAlreadyQueued ? "already_queued" : "queued",
    headRefOid: initial.headRefOid,
    usedMergeQueue: true,
    movedForward: !failed,
    queuePosition: position,
    movedPrs,
    ...(failed ? { movedForwardFailed: true } : {}),
    message: buildMoveForwardMessage({ prNumber: initial.prNumber, position, movedPrs, failedPrs }),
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
      ok: true,
      outcome: "already_queued",
      headRefOid: inspected.headRefOid,
      usedMergeQueue: true,
      alreadyRunning: true,
      movedForward: false,
      queuePosition: entry.position,
      movedPrs: [],
      message: `pull request #${String(inspected.prNumber)} is already running checks at position ${pos}; not moved`,
    };
  }
  const wasAlreadyQueued = inspected.isInMergeQueue;
  if (!wasAlreadyQueued) {
    const enqueued = await sendStandardMerge(ctx, params, inspected);
    if (!enqueued.ok) return enqueued;
  }
  const refreshed = await inspectState(ctx, params);
  const current = refreshed.ok ? refreshed : inspected;
  return runMoveForwardLoop(ctx, params, current, wasAlreadyQueued);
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
  if (params.jump === true) return executeJumpMerge(ctx, inspected, params.confirmJump);
  if (params.moveForward === true) return executeMoveForwardMerge(ctx, params, inspected);
  return sendStandardMerge(ctx, params, inspected);
}

export function createGithubMergeAdapter(options: GithubMergeAdapterOptions = {}): GithubMergeAdapter {
  const ctx: AdapterCtx = {
    ghCommand: options.ghCommand ?? "gh",
    timeoutMs: resolveGithubCliTimeoutMs(options.timeoutMs),
    sleep: options.sleep ?? defaultSleep,
    moveForwardDelayMs: options.moveForwardDelayMs ?? DEFAULT_MOVE_FORWARD_DELAY_MS,
    rateLimitBackoffMs: options.rateLimitBackoffMs ?? DEFAULT_RATE_LIMIT_BACKOFF_MS,
  };
  return {
    inspectPullRequestMergeState: (params) => inspectState(ctx, params),
    executePullRequestMerge: (params) => executeMerge(ctx, params),
  };
}
