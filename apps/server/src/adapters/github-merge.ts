import { spawn } from "node:child_process";
import { buildGhEnv, parseGithubRemote, resolveGithubCliTimeoutMs, type GithubRepoTarget } from "./github-cli-rules.ts";
import {
  buildPrChecksArgv,
  buildPrMergeStateGraphqlArgv,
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

export { evaluateMergePollState };

const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 256 * 1024;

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

interface RawGhOutput {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly spawnErrorCode?: string;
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

function appendBounded(chunks: Buffer[], chunk: Buffer, current: number, max: number): number {
  const remaining = max - current;
  if (remaining <= 0) return current;
  const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
  chunks.push(slice);
  return current + slice.length;
}

function runGhCommand(ctx: AdapterCtx, argv: readonly string[]): Promise<RawGhOutput> {
  return new Promise((resolve) => {
    const child = spawn(ctx.ghCommand, [...argv], { shell: false, stdio: ["ignore", "pipe", "pipe"], env: buildGhEnv() });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, ctx.timeoutMs);
    timer.unref();
    const finish = (exitCode: number | null, spawnErrorCode?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        ...(spawnErrorCode === undefined ? {} : { spawnErrorCode }),
      });
    };
    child.stdout.on("data", (chunk: Buffer) => { stdoutBytes = appendBounded(stdoutChunks, chunk, stdoutBytes, MAX_STDOUT_BYTES); });
    child.stderr.on("data", (chunk: Buffer) => { stderrBytes = appendBounded(stderrChunks, chunk, stderrBytes, MAX_STDERR_BYTES); });
    child.on("error", (err: NodeJS.ErrnoException) => { finish(null, err.code); });
    child.on("close", (code) => { finish(code); });
  });
}

function classifyRaw(raw: RawGhOutput): ReturnType<typeof classifyInspectGhFailure> {
  return classifyInspectGhFailure({
    exitCode: raw.exitCode,
    stdout: raw.stdout,
    stderr: raw.stderr,
    timedOut: raw.timedOut,
    ...(raw.spawnErrorCode === undefined ? {} : { spawnErrorCode: raw.spawnErrorCode }),
  });
}

async function fillMissingRollupChecks(ctx: AdapterCtx, target: GithubRepoTarget, snapshot: PullRequestMergeStateSnapshot): Promise<PullRequestMergeStateSnapshot> {
  const needsFallback = snapshot.rollupMissing && snapshot.state === "OPEN" && !snapshot.isInMergeQueue && snapshot.autoMergeRequest === null;
  if (!needsFallback) return snapshot;
  const checksRaw = await runGhCommand(ctx, buildPrChecksArgv(target, snapshot.prNumber));
  if (checksRaw.timedOut || checksRaw.spawnErrorCode !== undefined) return snapshot;
  const fallbackChecks = parseGhPrChecksJson(checksRaw.stdout);
  return fallbackChecks === null ? snapshot : { ...snapshot, failedChecks: fallbackChecks };
}

type InspectAttemptResult =
  | { readonly done: true; readonly result: InspectPullRequestMergeStateResult }
  | { readonly done: false; readonly message: string };

async function runInspectAttempt(ctx: AdapterCtx, params: GithubMergeParams, target: GithubRepoTarget, prNumber: number, attempt: number): Promise<InspectAttemptResult> {
  const raw = await runGhCommand(ctx, buildPrMergeStateGraphqlArgv(target, prNumber));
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
  const snapshot = await fillMissingRollupChecks(ctx, target, parsed.snapshot);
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

function precheckMerge(inspected: PullRequestMergeStateSnapshot, expectedHeadCommit?: string): ExecutePullRequestMergeResult | null {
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

async function executeMerge(ctx: AdapterCtx, params: GithubMergeParams): Promise<ExecutePullRequestMergeResult> {
  const inspected = await inspectState(ctx, params);
  if (!inspected.ok) return { ok: false, outcome: inspected.kind, attempts: inspected.attempts, message: inspected.message };
  const early = precheckMerge(inspected, params.expectedHeadCommit);
  if (early !== null) return early;
  const plan = planPrMergeCommand({ snapshot: inspected, ...(params.mergeMethod === undefined ? {} : { mergeMethod: params.mergeMethod }) });
  if (!plan.ok) return { ok: false, outcome: plan.outcome, headRefOid: inspected.headRefOid, message: plan.message };
  const raw = await runGhCommand(ctx, plan.argv);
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
  const combined = [raw.stderr.trim(), raw.stdout.trim()].filter((part) => part.length > 0).join("\n");
  if (isHeadMismatchError(combined)) {
    return { ok: false, outcome: "head_mismatch", headRefOid: inspected.headRefOid, message: combined.length > 0 ? combined : "head branch was modified" };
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
