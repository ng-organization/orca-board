import {
  WorkGroupRosterDocSchema,
  workGroupRosterDocName,
  type MergeMethod,
  type MergeWorkGroupInput,
  type MergeWorkGroupOutput,
  type OrchestrationMergeConfig,
  type ProjectOverridesTable,
  type WorkGroupMergeMethod,
  type WorkGroupMergeTaskRecord,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { parseGithubRemote } from "../adapters/github-cli-rules.ts";
import type { GithubMergeAdapter } from "../adapters/github-merge.ts";
import type {
  ExecutePullRequestMergeResult,
  LostPullRequest,
  PullRequestMergeStateSnapshot,
} from "../adapters/github-merge-rules.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import type { WorkGroupResult, WorkGroupServiceError } from "./work-group-access.ts";
import { readDocOrNull } from "./work-group-doc-cas.ts";
import {
  buildMergeSlotKey,
  buildMergeTaskId,
  deliverMergeTerminalReport,
  sameHeadCommit,
  type WorkGroupMergeWatcherDeps,
} from "./work-group-merge-doc.ts";
import { readMergesDoc, recordSentMerge, removeMergeTasks, updateMergeTask } from "./work-group-merge-ledger.ts";
import { applyMoveMetadata, taskRecordToMergeOutput, type MergeMoveMetadata } from "./work-group-merge-summary.ts";
import type { WorkGroupMergeWatcher } from "./work-group-merge-watcher.ts";
import type { OpenMove } from "./work-group-merge-move.ts";
import { checkMergeMethodAllowed, type MergeMethodOverrideOrigin } from "./work-group-node-checks.ts";

export interface MergeWorkGroupDeps {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly projectResolver?: ProjectResolverPort;
  readonly githubMergeAdapter: GithubMergeAdapter;
  readonly mergeConfig: OrchestrationMergeConfig;
  readonly projectOverrides: ProjectOverridesTable;
  readonly projectMergeMethodOrigins: Readonly<Record<string, MergeMethodOverrideOrigin>>;
  readonly watcher: WorkGroupMergeWatcher;
  readonly watcherDeps: WorkGroupMergeWatcherDeps;
  readonly inFlightEnqueues: Map<string, Promise<WorkGroupResult<WorkGroupMergeTaskRecord | MergeWorkGroupOutput>>>;
  readonly now: () => Date;
}

function invalidInput(field: string, message: string): WorkGroupServiceError {
  return { ok: false, code: "INVALID_INPUT", field, message };
}

function mapExecuteError(execRes: ExecutePullRequestMergeResult): WorkGroupServiceError {
  if (execRes.outcome === "head_mismatch") return invalidInput("headCommit", execRes.message);
  if (execRes.outcome === "method_not_allowed") return invalidInput("groupId", execRes.message);
  if (execRes.outcome === "transient_unavailable") return { ok: false, code: "BACKEND_UNAVAILABLE", message: execRes.message };
  return invalidInput("pr", execRes.message);
}

function pickMoveMeta(execRes: ExecutePullRequestMergeResult): MergeMoveMetadata {
  return {
    movedForward: execRes.movedForward,
    queuePosition: execRes.queuePosition,
    movedPrs: execRes.movedPrs,
    movedForwardFailed: execRes.movedForwardFailed,
    noMergeQueue: execRes.noMergeQueue,
    alreadyRunning: execRes.alreadyRunning,
    moveNote: execRes.moveNote,
    lostPrs: execRes.lostPrs,
  };
}

interface ResolvedMergeContext {
  readonly roster: WorkGroupRosterDoc;
  readonly remote: string;
  readonly repoSlug: string;
  readonly inspected: PullRequestMergeStateSnapshot;
  readonly selectedMethod: WorkGroupMergeMethod;
  readonly strategyMethod?: MergeMethod;
}

async function resolveGroupGithubTarget(
  deps: MergeWorkGroupDeps,
  input: MergeWorkGroupInput,
): Promise<{ readonly ok: true; readonly roster: WorkGroupRosterDoc; readonly remote: string; readonly repoSlug: string } | WorkGroupServiceError> {
  const rosterDoc = await readDocOrNull(deps.herdrClient, workGroupRosterDocName(input.groupId), (raw) =>
    WorkGroupRosterDocSchema.parse(raw),
  );
  if (rosterDoc.value === null) {
    return invalidInput("groupId", `Work group "${input.groupId}" does not exist.`);
  }
  if (deps.projectResolver === undefined) {
    return { ok: false, code: "BACKEND_UNAVAILABLE", message: "projectResolver is unavailable" };
  }
  const remote = await deps.projectResolver.lookupRemoteRepo(rosterDoc.value.projectId);
  if (remote === null) {
    return invalidInput("groupId", `Project "${rosterDoc.value.projectId}" does not have a GitHub remote repository.`);
  }
  const target = parseGithubRemote(remote);
  if (target === null) {
    return invalidInput("groupId", `Project remote "${remote}" is not a GitHub repository.`);
  }
  return { ok: true, roster: rosterDoc.value, remote, repoSlug: target.slug };
}

function validateMethodAndHead(
  deps: MergeWorkGroupDeps,
  input: MergeWorkGroupInput,
  roster: WorkGroupRosterDoc,
  repoSlug: string,
  inspected: PullRequestMergeStateSnapshot,
): { readonly ok: true; readonly selectedMethod: WorkGroupMergeMethod; readonly strategyMethod?: MergeMethod } | WorkGroupServiceError {
  const methodCheck = checkMergeMethodAllowed({
    repoAllowed: inspected.repoAllowedMethods,
    repoSlug,
    projectId: roster.projectId,
    projectOverrides: deps.projectOverrides,
    projectMergeMethodOrigins: deps.projectMergeMethodOrigins,
  });
  if (!methodCheck.ok && (methodCheck.reason === "merge_method_disallowed" || !inspected.requiresMergeQueue)) {
    return invalidInput("groupId", methodCheck.message);
  }
  const expectedHead = input.headCommit?.trim() ?? "";
  if (expectedHead.length > 0 && !sameHeadCommit(expectedHead, inspected.headRefOid)) {
    return invalidInput("headCommit", `head commit mismatch: expected ${expectedHead}, got ${inspected.headRefOid}`);
  }
  if (inspected.requiresMergeQueue) {
    return { ok: true, selectedMethod: "merge_queue" };
  }
  const strategy = methodCheck.ok ? methodCheck.method : "merge";
  return { ok: true, selectedMethod: strategy, strategyMethod: strategy };
}

async function resolveAndValidateMergeContext(
  deps: MergeWorkGroupDeps,
  input: MergeWorkGroupInput,
): Promise<{ readonly ok: true; readonly ctx: ResolvedMergeContext } | WorkGroupServiceError> {
  const resolved = await resolveGroupGithubTarget(deps, input);
  if (!resolved.ok) return resolved;
  const inspected = await deps.githubMergeAdapter.inspectPullRequestMergeState({
    remote: resolved.remote,
    pr: input.pr,
    retryAttempts: deps.mergeConfig.githubRetryAttempts,
    retryBackoffSeconds: deps.mergeConfig.githubRetryBackoffSeconds,
  });
  if (!inspected.ok) {
    return inspected.kind === "transient_unavailable"
      ? { ok: false, code: "BACKEND_UNAVAILABLE", message: inspected.message }
      : invalidInput("pr", inspected.message);
  }
  const validated = validateMethodAndHead(deps, input, resolved.roster, resolved.repoSlug, inspected);
  if (!validated.ok) return validated;
  return {
    ok: true,
    ctx: {
      roster: resolved.roster,
      remote: resolved.remote,
      repoSlug: resolved.repoSlug,
      inspected,
      selectedMethod: validated.selectedMethod,
      ...(validated.strategyMethod !== undefined ? { strategyMethod: validated.strategyMethod } : {}),
    },
  };
}

function buildDirectTerminalOutput(
  ctx: ResolvedMergeContext,
  headCommit: string,
  status: "merged" | "closed",
  failedChecks: readonly PullRequestMergeStateSnapshot["failedChecks"][number][],
  delivery: { readonly seq: number; readonly summary: string },
): MergeWorkGroupOutput {
  return {
    groupId: ctx.roster.groupId, prNumber: ctx.inspected.prNumber, prUrl: ctx.inspected.url,
    repoSlug: ctx.repoSlug, headCommit, method: ctx.selectedMethod, status, enqueued: false,
    inboxSeq: delivery.seq, failedChecks: [...failedChecks], reasons: [], conflictStatusUnavailable: false,
    summary: delivery.summary,
  };
}

async function handleAlreadyTerminalPr(
  deps: MergeWorkGroupDeps,
  ctx: ResolvedMergeContext,
  existingWaiting: WorkGroupMergeTaskRecord | undefined,
): Promise<WorkGroupResult<MergeWorkGroupOutput>> {
  const status = ctx.inspected.state === "MERGED" ? "merged" : "closed";
  const failedChecks = status === "closed" ? ctx.inspected.failedChecks : [];
  if (existingWaiting !== undefined) {
    const finalized = await deps.watcher.finalizeTask(existingWaiting, {
      status, prUrl: ctx.inspected.url, headCommit: ctx.inspected.headRefOid, failedChecks,
    });
    if (finalized !== null) return { ok: true, output: taskRecordToMergeOutput(finalized, true) };
    return invalidInput("groupId", `Work group "${ctx.roster.groupId}" was disbanded.`);
  }
  const delivery = await deliverMergeTerminalReport(deps.watcherDeps, {
    roundKey: buildMergeTaskId(ctx.roster.groupId, ctx.inspected.prNumber),
    groupId: ctx.roster.groupId, prNumber: ctx.inspected.prNumber, repoSlug: ctx.repoSlug,
    prUrl: ctx.inspected.url, headCommit: ctx.inspected.headRefOid, method: ctx.selectedMethod, status, failedChecks,
  });
  return { ok: true, output: buildDirectTerminalOutput(ctx, ctx.inspected.headRefOid, status, failedChecks, delivery) };
}

async function deliverImmediateMerge(
  deps: MergeWorkGroupDeps,
  ctx: ResolvedMergeContext,
  headCommit: string,
  meta: MergeMoveMetadata,
): Promise<MergeWorkGroupOutput> {
  for (const id of await removeMergeTasks(deps.watcherDeps, ctx.roster.groupId, ctx.inspected.prNumber)) deps.watcher.cancelTask(id);
  const delivery = await deliverMergeTerminalReport(deps.watcherDeps, {
    roundKey: buildMergeTaskId(ctx.roster.groupId, ctx.inspected.prNumber),
    groupId: ctx.roster.groupId, prNumber: ctx.inspected.prNumber, repoSlug: ctx.repoSlug,
    prUrl: ctx.inspected.url, headCommit, method: ctx.selectedMethod, status: "merged", failedChecks: [],
    moveNote: meta.moveNote,
  });
  return applyMoveMetadata(buildDirectTerminalOutput(ctx, headCommit, "merged", [], delivery), meta);
}

const DEFAULT_RECORD_RETRY_DELAY_MS = 250;
const MAX_RECORD_RETRY_DELAY_MS = 2_000;

function waitMs(delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

/**
 * Writes down that this merge is waited on, without starting to watch it. Retries transient ledger
 * failures so a merge that already reached the queue is not left unwatched on a single hiccup.
 */
async function recordWaitingMergeTask(
  deps: MergeWorkGroupDeps,
  input: MergeWorkGroupInput,
  ctx: ResolvedMergeContext,
  headCommit: string,
  seenInQueue: boolean,
): Promise<WorkGroupMergeTaskRecord> {
  const waitMinutes = input.waitMinutes ?? deps.mergeConfig.defaultWaitMinutes;
  const nowDate = deps.now();
  const task: WorkGroupMergeTaskRecord = {
    id: buildMergeTaskId(input.groupId, ctx.inspected.prNumber),
    groupId: input.groupId,
    projectId: ctx.roster.projectId,
    remote: ctx.remote,
    repoSlug: ctx.repoSlug,
    prNumber: ctx.inspected.prNumber,
    prUrl: ctx.inspected.url,
    headCommit,
    method: ctx.selectedMethod,
    enqueuedAt: nowDate.toISOString(),
    deadlineAt: new Date(nowDate.getTime() + waitMinutes * 60_000).toISOString(),
    status: "waiting",
    failedChecks: [],
    seenInQueue,
  };
  const maxAttempts = Math.max(2, deps.mergeConfig.githubRetryAttempts);
  const baseDelayMs = Math.min(deps.watcherDeps.mergePollIntervalMs ?? DEFAULT_RECORD_RETRY_DELAY_MS, DEFAULT_RECORD_RETRY_DELAY_MS);
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const recorded = await recordSentMerge(deps.watcherDeps, task);
      // A wait for an earlier commit of this pull request is over.
      for (const id of recorded.dropped) deps.watcher.cancelTask(id);
      return recorded.task;
    } catch (err: unknown) {
      lastError = err;
      deps.watcherDeps.logger.warn("work_group_merge_record_waiting_failed", {
        taskId: task.id,
        groupId: input.groupId,
        prNumber: ctx.inspected.prNumber,
        attempt,
        maxAttempts,
        error: err instanceof Error ? err.message : String(err),
      });
      if (attempt < maxAttempts) {
        await waitMs(Math.min(baseDelayMs * 2 ** (attempt - 1), MAX_RECORD_RETRY_DELAY_MS));
      }
    }
  }
  const detail = lastError instanceof Error ? lastError.message : String(lastError);
  const where = seenInQueue ? "is already in the merge queue" : "was already sent";
  throw new Error(
    `PR #${String(ctx.inspected.prNumber)} (${ctx.repoSlug}) ${where}, but it is not being watched right now because recording the waiting task failed after ${String(maxAttempts)} attempts: ${detail}`,
  );
}

function canReuseWaitingTask(
  existing: WorkGroupMergeTaskRecord,
  liveHead: string,
  expectedHeadCommit?: string,
): boolean {
  if (!sameHeadCommit(existing.headCommit, liveHead)) return false;
  return expectedHeadCommit === undefined || sameHeadCommit(existing.headCommit, expectedHeadCommit);
}

/**
 * Waits on what was just sent. The wait is taken from the book as it is now: the one read before the send
 * may have been judged over meanwhile. The note of a move comes second; not getting it written does not
 * stop the watch.
 */
async function watchSentTask(
  deps: MergeWorkGroupDeps,
  input: MergeWorkGroupInput,
  ctx: ResolvedMergeContext,
  headCommit: string,
  seenInQueue: boolean,
  moveNote: string | undefined,
): Promise<WorkGroupMergeTaskRecord> {
  const task = await recordWaitingMergeTask(deps, input, ctx, headCommit, seenInQueue);
  let answer = task;
  if (moveNote !== undefined && moveNote.length > 0) {
    try {
      const noted = await updateMergeTask(deps.watcherDeps, task.id, { kind: "move_note", moveNote });
      if (noted.kind === "written") answer = noted.task;
    } catch (err: unknown) {
      deps.watcherDeps.logger.warn("work_group_merge_note_failed", { taskId: task.id, error: err instanceof Error ? err.message : String(err) });
      answer = { ...task, moveNote };
    }
  }
  deps.watcher.trackAndPoll(answer);
  return answer;
}

/**
 * A move writes its target down as waited on before it takes anything out, so a restart in mid-move does
 * not lose it. Watching starts after the move; the target is not judged while it lasts.
 */
function openMove(deps: MergeWorkGroupDeps, input: MergeWorkGroupInput, ctx: ResolvedMergeContext): OpenMove | undefined {
  if (input.moveForward !== true) return undefined;
  const target = { groupId: ctx.roster.groupId, remote: ctx.remote, repoSlug: ctx.repoSlug, prNumber: ctx.inspected.prNumber };
  return deps.watcher.moves.open(target, async () => {
    await recordWaitingMergeTask(deps, input, ctx, ctx.inspected.headRefOid, true);
  });
}

async function enqueueOrReuseMergeTask(
  deps: MergeWorkGroupDeps,
  input: MergeWorkGroupInput,
  ctx: ResolvedMergeContext,
  onMoveMeta?: (meta: MergeMoveMetadata) => void,
): Promise<WorkGroupResult<WorkGroupMergeTaskRecord | MergeWorkGroupOutput>> {
  const mergesDoc = await readMergesDoc(deps.herdrClient);
  const existingWaiting = mergesDoc.tasks.find(
    (item) => item.groupId === input.groupId && item.prNumber === input.pr && item.status === "waiting",
  );
  if (ctx.inspected.state === "MERGED" || ctx.inspected.state === "CLOSED") {
    return handleAlreadyTerminalPr(deps, ctx, existingWaiting);
  }
  const wantsReorder = input.moveForward === true || input.jump === true;
  const stillQueued = ctx.inspected.isInMergeQueue || ctx.inspected.autoMergeRequest !== null;
  if (existingWaiting !== undefined && !wantsReorder && stillQueued && canReuseWaitingTask(existingWaiting, ctx.inspected.headRefOid, input.headCommit)) {
    deps.watcher.trackAndPoll(existingWaiting);
    return { ok: true, output: existingWaiting };
  }
  const move = openMove(deps, input, ctx);
  let lost: readonly LostPullRequest[] = [];
  try {
    const execRes = await deps.githubMergeAdapter.executePullRequestMerge({
      remote: ctx.remote,
      pr: input.pr,
      retryAttempts: deps.mergeConfig.githubRetryAttempts,
      retryBackoffSeconds: deps.mergeConfig.githubRetryBackoffSeconds,
      expectedHeadCommit: input.headCommit ?? ctx.inspected.headRefOid,
      ...(ctx.strategyMethod !== undefined ? { mergeMethod: ctx.strategyMethod } : {}),
      ...(input.moveForward === true ? { moveForward: true } : {}),
      ...(input.jump === true ? { jump: true } : {}),
      ...(input.confirmJump === true ? { confirmJump: true } : {}),
      ...(move !== undefined ? { moveLog: move.log } : {}),
    });
    // A refused or failed send leaves the earlier task watched.
    if (!execRes.ok) return mapExecuteError(execRes);
    lost = execRes.lostPrs ?? [];
    const headCommit = execRes.headRefOid ?? ctx.inspected.headRefOid;
    const meta = pickMoveMeta(execRes);
    onMoveMeta?.(meta);
    if (execRes.outcome === "merged") {
      return { ok: true, output: await deliverImmediateMerge(deps, ctx, headCommit, meta) };
    }
    const queued = execRes.outcome === "queued" || execRes.outcome === "already_queued";
    const task = await watchSentTask(deps, input, ctx, headCommit, queued, meta.moveNote);
    return { ok: true, output: task };
  } finally {
    await move?.finish(lost);
  }
}

function isMergeTaskRecord(value: WorkGroupMergeTaskRecord | MergeWorkGroupOutput): value is WorkGroupMergeTaskRecord {
  return "enqueuedAt" in value;
}

export async function runMergeWorkGroupOp(
  deps: MergeWorkGroupDeps,
  input: MergeWorkGroupInput,
  signal?: AbortSignal,
): Promise<WorkGroupResult<MergeWorkGroupOutput>> {
  const ctxRes = await resolveAndValidateMergeContext(deps, input);
  if (!ctxRes.ok) return ctxRes;
  const reorder = input.moveForward === true || input.jump === true;
  const admitted = await deps.watcher.moves.admit(ctxRes.ctx.repoSlug, input.pr, reorder);
  if (!admitted.ok) return invalidInput("pr", admitted.message);
  const key = buildMergeSlotKey(input.groupId, input.pr);
  let moveMeta: MergeMoveMetadata | undefined;
  let pending = deps.inFlightEnqueues.get(key);
  // Joining a send already under way would drop the reorder without a word.
  if (pending !== undefined && reorder) {
    admitted.release();
    return invalidInput("pr", `PR #${String(input.pr)} is being sent right now; nothing was done for this request, send it again in a moment`);
  }
  if (pending === undefined) {
    pending = enqueueOrReuseMergeTask(deps, input, ctxRes.ctx, (meta) => { moveMeta = meta; }).finally(() => {
      deps.inFlightEnqueues.delete(key);
      admitted.release();
    });
    deps.inFlightEnqueues.set(key, pending);
  }
  const outcome = await pending;
  if (!outcome.ok) return outcome;
  if (!isMergeTaskRecord(outcome.output)) return { ok: true, output: outcome.output };
  const task = outcome.output;
  // Something left outside the queue is not to be kept until the merge: it is answered at once.
  if (!input.wait || moveMeta?.lostPrs !== undefined) {
    const base = taskRecordToMergeOutput(task, true);
    return { ok: true, output: moveMeta === undefined ? base : applyMoveMetadata(base, moveMeta) };
  }
  const settled = await deps.watcher.waitForTask(task.id, signal);
  const base = taskRecordToMergeOutput(settled ?? task, true);
  return { ok: true, output: moveMeta === undefined ? base : applyMoveMetadata(base, moveMeta) };
}
