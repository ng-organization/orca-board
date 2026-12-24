import { runGhRawProcess, type GhRawProcessResult } from "./github-cli-process.ts";
import { parseGithubRemote, resolveGithubCliTimeoutMs, type GithubRepoTarget } from "./github-cli-rules.ts";
import {
  buildPrChecksArgv,
  buildPrMergeStateGraphqlArgv,
  buildRequiredChecksArgv,
  classifyInspectGhFailure,
  computeRetryBackoffMs,
  evaluateMergePollState,
  isHeadMismatchError,
  normalizeRetryAttempts,
  parseGhPrChecksJson,
  parseGraphqlMergeState,
  planPrMergeCommand,
  resolvePrNumber,
  type ExecutePullRequestMergeResult,
  type GithubMergeParams,
  type InspectPullRequestMergeStateResult,
  type PullRequestMergeStateSnapshot,
} from "./github-merge-rules.ts";
import { parseRequiredChecksJson } from "./github-merge-checks.ts";
import { buildCompareArgv, mergeCommitRefusal, parseCompareHasMergeCommit } from "./github-merge-commits.ts";

export { evaluateMergePollState };

type SleepFn = (ms: number) => Promise<void>;
export interface GithubMergeAdapterOptions {
  readonly ghCommand?: string;
  readonly timeoutMs?: number;
  readonly sleep?: SleepFn;
}
export interface GithubMergeAdapter {
  inspectPullRequestMergeState(params: GithubMergeParams): Promise<InspectPullRequestMergeStateResult>;
  executePullRequestMerge(params: GithubMergeParams): Promise<ExecutePullRequestMergeResult>;
}

interface AdapterCtx {
  readonly ghCommand: string;
  readonly timeoutMs: number;
  readonly sleep: SleepFn;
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
  if (inspected.isInMergeQueue) {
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

async function executeMerge(ctx: AdapterCtx, params: GithubMergeParams): Promise<ExecutePullRequestMergeResult> {
  const inspected = await inspectState(ctx, params);
  if (!inspected.ok) return { ok: false, outcome: inspected.kind, attempts: inspected.attempts, message: inspected.message };
  const early = precheckMerge(inspected, params.expectedHeadCommit);
  if (early !== null) {
    if (early.outcome !== "auto_merge_enabled") return early;
    // Auto-merge will send the current head by itself, so it needs the same check.
    const armed = inspected.requiresMergeQueue ? inspected.queueMergeMethod : inspected.autoMergeRequest?.mergeMethod;
    return (await refuseMergeCommits(ctx, params, inspected, armed === "REBASE")) ?? early;
  }
  const plan = planPrMergeCommand({ snapshot: inspected, ...(params.mergeMethod === undefined ? {} : { mergeMethod: params.mergeMethod }) });
  if (!plan.ok) return { ok: false, outcome: plan.outcome, headRefOid: inspected.headRefOid, message: plan.message };
  const rebases = plan.usedMergeQueue ? inspected.queueMergeMethod === "REBASE" : plan.mergeMethod === "rebase";
  const refused = await refuseMergeCommits(ctx, params, inspected, rebases);
  if (refused !== null) return refused;
  const raw = await runGh(ctx, plan.argv);
  if (raw.exitCode === 0 && !raw.timedOut && raw.spawnErrorCode === undefined) {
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

export function createGithubMergeAdapter(options: GithubMergeAdapterOptions = {}): GithubMergeAdapter {
  const ctx: AdapterCtx = {
    ghCommand: options.ghCommand ?? "gh",
    timeoutMs: resolveGithubCliTimeoutMs(options.timeoutMs),
    sleep: options.sleep ?? defaultSleep,
  };
  return {
    inspectPullRequestMergeState: (params) => inspectState(ctx, params),
    executePullRequestMerge: (params) => executeMerge(ctx, params),
  };
}
