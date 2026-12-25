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
  deliverMergeMoveNotice,
  deliverMergeTerminalReport,
  readMergesDoc,
  removePrTaskFromMergesDoc,
  sameHeadCommit,
  upsertWaitingTaskInDoc,
  type WorkGroupMergeWatcherDeps,
} from "./work-group-merge-doc.ts";
import { applyMoveMetadata, taskRecordToMergeOutput, type MergeMoveMetadata } from "./work-group-merge-summary.ts";
import type { WorkGroupMergeWatcher } from "./work-group-merge-watcher.ts";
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
    jumped: execRes.jumped,
    moveNote: execRes.moveNote,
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
  await removePrTaskFromMergesDoc(deps.watcherDeps, ctx.roster.groupId, ctx.inspected.prNumber);
  const delivery = await deliverMergeTerminalReport(deps.watcherDeps, {
    roundKey: buildMergeTaskId(ctx.roster.groupId, ctx.inspected.prNumber),
    groupId: ctx.roster.groupId, prNumber: ctx.inspected.prNumber, repoSlug: ctx.repoSlug,
    prUrl: ctx.inspected.url, headCommit, method: ctx.selectedMethod, status: "merged", failedChecks: [],
  });
  return applyMoveMetadata(buildDirectTerminalOutput(ctx, headCommit, "merged", [], delivery), meta);
}

async function persistWaitingMergeTask(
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
  const persisted = await upsertWaitingTaskInDoc(deps.watcherDeps, task);
  deps.watcher.trackAndPoll(persisted.task);
  return persisted.task;
}

function canReuseWaitingTask(
  existing: WorkGroupMergeTaskRecord,
  liveHead: string,
  expectedHeadCommit?: string,
): boolean {
  if (!sameHeadCommit(existing.headCommit, liveHead)) return false;
  return expectedHeadCommit === undefined || sameHeadCommit(existing.headCommit, expectedHeadCommit);
}

async function maybeDeliverMoveNotice(
  deps: MergeWorkGroupDeps,
  ctx: ResolvedMergeContext,
  headCommit: string,
  meta: MergeMoveMetadata,
  wantsReorder: boolean,
): Promise<void> {
  if (!wantsReorder || meta.moveNote === undefined) return;
  const shouldPost = meta.movedForward === true || meta.movedForwardFailed === true || meta.jumped === true || meta.moveNote.length > 0;
  if (!shouldPost) return;
  await deliverMergeMoveNotice(deps.watcherDeps, {
    groupId: ctx.roster.groupId,
    prNumber: ctx.inspected.prNumber,
    prUrl: ctx.inspected.url,
    headCommit,
    summary: meta.moveNote,
    failed: meta.movedForwardFailed === true,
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
  if (existingWaiting !== undefined && !wantsReorder && canReuseWaitingTask(existingWaiting, ctx.inspected.headRefOid, input.headCommit)) {
    deps.watcher.trackAndPoll(existingWaiting);
    return { ok: true, output: existingWaiting };
  }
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
  });
  // A refused or failed send leaves the earlier task watched.
  if (!execRes.ok) return mapExecuteError(execRes);
  const headCommit = execRes.headRefOid ?? ctx.inspected.headRefOid;
  const meta = pickMoveMeta(execRes);
  onMoveMeta?.(meta);
  if (execRes.outcome === "merged") {
    if (existingWaiting !== undefined) deps.watcher.cancelTask(existingWaiting.id);
    return { ok: true, output: await deliverImmediateMerge(deps, ctx, headCommit, meta) };
  }
  await maybeDeliverMoveNotice(deps, ctx, headCommit, meta, wantsReorder);
  if (existingWaiting !== undefined && wantsReorder && canReuseWaitingTask(existingWaiting, headCommit, input.headCommit)) {
    deps.watcher.trackAndPoll(existingWaiting);
    return { ok: true, output: existingWaiting };
  }
  if (existingWaiting !== undefined) deps.watcher.cancelTask(existingWaiting.id);
  const queued = execRes.outcome === "queued" || execRes.outcome === "already_queued";
  const task = await persistWaitingMergeTask(deps, input, ctx, headCommit, queued);
  return { ok: true, output: task };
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
  const key = buildMergeSlotKey(input.groupId, input.pr);
  let moveMeta: MergeMoveMetadata | undefined;
  let pending = deps.inFlightEnqueues.get(key);
  if (pending === undefined) {
    pending = enqueueOrReuseMergeTask(deps, input, ctxRes.ctx, (meta) => { moveMeta = meta; }).finally(() => {
      deps.inFlightEnqueues.delete(key);
    });
    deps.inFlightEnqueues.set(key, pending);
  }
  const outcome = await pending;
  if (!outcome.ok) return outcome;
  if (!isMergeTaskRecord(outcome.output)) return { ok: true, output: outcome.output };
  const task = outcome.output;
  if (!input.wait) {
    const base = taskRecordToMergeOutput(task, true);
    return { ok: true, output: moveMeta === undefined ? base : applyMoveMetadata(base, moveMeta) };
  }
  const settled = await deps.watcher.waitForTask(task.id, signal);
  const base = taskRecordToMergeOutput(settled ?? task, true);
  return { ok: true, output: moveMeta === undefined ? base : applyMoveMetadata(base, moveMeta) };
}
