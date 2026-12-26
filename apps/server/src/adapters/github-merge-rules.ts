import {
  RepoAllowedMergeMethodsSchema,
  inferProjectMergeMethod,
  parseJson,
  type MergeMethod,
  type RepoAllowedMergeMethods,
} from "@orca-board/contract";
import { z } from "zod";
import type { GithubRepoTarget } from "./github-cli-rules.ts";
import {
  RollupSchema,
  classifyInspectGhFailure,
  extractFailedChecks,
  isHtmlOrNonJsonError,
  readCheckResults,
  type CheckResult,
  type FailedCheck,
} from "./github-merge-checks.ts";

export {
  classifyInspectGhFailure,
  extractFailedChecks,
  isHeadMismatchError,
  parseGhPrChecksJson,
} from "./github-merge-checks.ts";

interface MergeQueueEntry {
  readonly state: string;
  readonly position: number | null;
}
export interface MergeQueueMember {
  readonly prId: string;
  readonly prNumber: number;
  readonly position: number | null;
  readonly state: string;
  readonly headRefOid?: string;
}
/** Where a move writes down what it takes out of the queue. */
export interface MergeMoveLog {
  /** The target is in the queue; nothing has been taken out yet. */
  queued(): Promise<void>;
  /** Before a pull request is taken out. One that could not be written down stays where it is. */
  removing(member: MergeQueueMember): Promise<{ readonly kind: "recorded" | "not_recorded" }>;
  /** It is in the queue again, or no longer needs to be. */
  returned(prNumber: number): Promise<void>;
}
export interface LostPullRequest {
  readonly prNumber: number;
  /** `false`: the queue could not be read, so it is not known to be outside. */
  readonly checked: boolean;
}
export type SendBackOutcome = "returned" | "gone" | "lost" | "unreadable";
interface AutoMergeRequest {
  readonly enabledAt: string;
  readonly mergeMethod: string | null;
}
export interface PullRequestMergeStateSnapshot {
  readonly remote: string;
  readonly repoSlug: string;
  readonly prNumber: number;
  readonly pullRequestId?: string;
  readonly url: string;
  readonly state: "OPEN" | "MERGED" | "CLOSED";
  readonly headRefOid: string;
  readonly baseRefName: string;
  readonly requiresMergeQueue: boolean;
  readonly isInMergeQueue: boolean;
  readonly mergeQueueEntry: MergeQueueEntry | null;
  readonly mergeQueueEntries?: readonly MergeQueueMember[];
  readonly autoMergeRequest: AutoMergeRequest | null;
  readonly repoAllowedMethods: RepoAllowedMergeMethods;
  readonly autoMergeAllowed: boolean;
  readonly rollupState: string | null;
  readonly rollupMissing: boolean;
  readonly failedChecks: readonly FailedCheck[];
  readonly mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  readonly checkResults: readonly CheckResult[];
  /** More checks than one page of the query holds. */
  readonly checksTruncated: boolean;
  readonly queueMergeMethod: "MERGE" | "REBASE" | "SQUASH" | null;
  /** `null`: not every commit was read and none of the read ones is a merge commit. */
  readonly hasMergeCommit: boolean | null;
}
type InspectErrorKind = "transient_unavailable" | "not_on_github" | "not_logged_in" | "no_access" | "not_found" | "failed";
export type InspectPullRequestMergeStateResult =
  | ({ readonly ok: true } & PullRequestMergeStateSnapshot)
  | { readonly ok: false; readonly kind: InspectErrorKind; readonly attempts: number; readonly message: string };
type MergePollVerdict = "merged" | "closed" | "waiting" | "ejected" | "unknown";
export type MergePollStateResult =
  | { readonly verdict: Extract<MergePollVerdict, "merged">; readonly url: string; readonly headRefOid: string }
  | { readonly verdict: Extract<MergePollVerdict, "closed">; readonly url: string; readonly headRefOid: string }
  | { readonly verdict: Extract<MergePollVerdict, "waiting">; readonly url: string; readonly headRefOid: string; readonly isInMergeQueue: boolean; readonly autoMergeEnabled: boolean; readonly mergeQueueEntry: MergeQueueEntry | null }
  | { readonly verdict: Extract<MergePollVerdict, "ejected">; readonly url: string; readonly headRefOid: string; readonly failedChecks: readonly FailedCheck[] }
  | { readonly verdict: Extract<MergePollVerdict, "unknown">; readonly reason: string; readonly message: string };
type ExecutePullRequestMergeOutcome =
  | "merged" | "already_queued" | "auto_merge_enabled" | "queued" | "head_mismatch"
  | "merge_commits" | "transient_unavailable" | "not_on_github" | "not_logged_in" | "no_access" | "not_found" | "method_not_allowed" | "failed";
export interface ExecutePullRequestMergeResult {
  readonly ok: boolean;
  readonly outcome: ExecutePullRequestMergeOutcome;
  readonly headRefOid?: string;
  readonly mergeMethod?: MergeMethod;
  readonly autoMerge?: boolean;
  readonly usedMergeQueue?: boolean;
  readonly attempts?: number;
  readonly movedForward?: boolean;
  readonly queuePosition?: number | null;
  readonly movedPrs?: readonly number[];
  readonly movedForwardFailed?: boolean;
  readonly noMergeQueue?: boolean;
  readonly alreadyRunning?: boolean;
  readonly jumped?: boolean;
  readonly moveNote?: string;
  /** Taken out of the queue by this move and not sent back. */
  readonly lostPrs?: readonly LostPullRequest[];
  readonly sentBack?: SendBackOutcome;
  readonly message: string;
}
export interface GithubMergeParams {
  readonly remote: string;
  readonly pr?: number;
  readonly prNumber?: number;
  readonly retryAttempts: number;
  readonly retryBackoffSeconds: number;
  readonly expectedHeadCommit?: string;
  readonly mergeMethod?: MergeMethod;
  readonly moveForward?: boolean;
  readonly jump?: boolean;
  readonly confirmJump?: boolean;
  readonly moveLog?: MergeMoveLog;
  /** Only puts back a pull request an earlier move took out; nothing else is done. */
  readonly sendBack?: { readonly prId: string; readonly headCommit?: string };
}

const PR_MERGE_STATE_QUERY = [
  "query($owner: String!, $name: String!, $number: Int!) {",
  "  repository(owner: $owner, name: $name) {",
  "    rebaseMergeAllowed squashMergeAllowed mergeCommitAllowed autoMergeAllowed",
  "    pullRequest(number: $number) {",
  "      id number url state headRefOid baseRefName mergeable",
  "      commits(first: 100) { pageInfo { hasNextPage } nodes { commit { oid parents(first: 2) { totalCount } } } }",
  "      baseRef { name }",
  "      isMergeQueueEnabled isInMergeQueue mergeQueueEntry { state position }",
  "      autoMergeRequest { enabledAt mergeMethod }",
  "      mergeQueue { id url configuration { mergeMethod } entries(first: 100) { nodes { position state pullRequest { id number headRefOid } } } }",
  "      statusCheckRollup { state contexts(first: 100) { pageInfo { hasNextPage } nodes {",
  "        __typename ... on CheckRun { name status conclusion detailsUrl startedAt checkSuite { workflowRun { event workflow { name } } } isRequired(pullRequestNumber: $number) }",
  "        ... on StatusContext { context state targetUrl isRequired(pullRequestNumber: $number) }",
  "      } } }",
  "    }",
  "  }",
  "}",
].join("\n");

const MergeQueueEntryNodeSchema = z.object({
  position: z.number().int().nullish(),
  state: z.string(),
  pullRequest: z.object({ id: z.string().min(1), number: z.number().int().positive(), headRefOid: z.string().nullish() }).nullish(),
});
const MergeQueueSchema = z
  .object({
    id: z.string().nullish(),
    url: z.string().nullish(),
    configuration: z.object({ mergeMethod: z.enum(["MERGE", "REBASE", "SQUASH"]) }).nullish(),
    entries: z.object({ nodes: z.array(MergeQueueEntryNodeSchema.nullable()).nullish() }).nullish(),
  })
  .nullish();
const CommitsSchema = z
  .object({
    pageInfo: z.object({ hasNextPage: z.boolean() }),
    nodes: z.array(z.object({ commit: z.object({ parents: z.object({ totalCount: z.number().int() }) }) })),
  })
  .nullish();
const PullRequestSchema = z.object({
  id: z.string().nullish(),
  number: z.number().int().positive(),
  url: z.string(),
  state: z.enum(["OPEN", "MERGED", "CLOSED"]),
  headRefOid: z.string().min(1),
  baseRefName: z.string().optional().default(""),
  baseRef: z.object({ name: z.string().optional() }).nullish(),
  isMergeQueueEnabled: z.boolean().optional().default(false),
  isInMergeQueue: z.boolean().optional().default(false),
  mergeQueueEntry: z.object({ state: z.string(), position: z.number().int().nullish() }).nullish(),
  autoMergeRequest: z.object({ enabledAt: z.string(), mergeMethod: z.string().nullish() }).nullish(),
  mergeQueue: MergeQueueSchema,
  statusCheckRollup: RollupSchema.nullish(),
  mergeable: z.enum(["MERGEABLE", "CONFLICTING", "UNKNOWN"]).optional().default("UNKNOWN"),
  commits: CommitsSchema,
});
const RepositorySchema = z.object({
  rebaseMergeAllowed: z.boolean(),
  squashMergeAllowed: z.boolean(),
  mergeCommitAllowed: z.boolean(),
  autoMergeAllowed: z.boolean().optional().default(false),
  pullRequest: PullRequestSchema.nullish(),
});
const GraphqlResponseSchema = z.object({
  data: z.object({ repository: RepositorySchema.nullish() }).nullish(),
  errors: z.array(z.object({ message: z.string(), type: z.string().optional() })).optional(),
});

export function resolvePrNumber(params: { readonly pr?: number; readonly prNumber?: number }): number | null {
  const value = params.pr ?? params.prNumber;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function normalizeRetryAttempts(attempts: number): number {
  return typeof attempts === "number" && Number.isFinite(attempts) ? Math.max(1, Math.trunc(attempts)) : 1;
}

export function computeRetryBackoffMs(attempt: number, retryBackoffSeconds: number): number {
  if (typeof retryBackoffSeconds !== "number" || !Number.isFinite(retryBackoffSeconds) || retryBackoffSeconds <= 0) return 0;
  return Math.max(1, Math.trunc(attempt * retryBackoffSeconds * 1000));
}

export function buildPrMergeStateGraphqlArgv(target: GithubRepoTarget, prNumber: number): readonly string[] {
  return ["api", "graphql", "-f", `query=${PR_MERGE_STATE_QUERY}`, "-f", `owner=${target.owner}`, "-f", `name=${target.repo}`, "-F", `number=${String(prNumber)}`];
}

export function buildPrChecksArgv(target: GithubRepoTarget, prNumber: number): readonly string[] {
  return ["pr", "checks", String(prNumber), "-R", target.slug, "--json", "name,state,bucket,link"];
}

export function buildRequiredChecksArgv(target: GithubRepoTarget, prNumber: number): readonly string[] {
  return [...buildPrChecksArgv(target, prNumber), "--required"];
}

export type ParseGraphqlMergeStateResult =
  | { readonly ok: true; readonly snapshot: PullRequestMergeStateSnapshot }
  | { readonly ok: false; readonly transient: boolean; readonly kind: InspectErrorKind; readonly message: string };

function missingGraphqlResult(errorMessages: readonly string[], fallbackMessage: string): ParseGraphqlMergeStateResult {
  if (errorMessages.length === 0) {
    return { ok: false, transient: false, kind: "not_found", message: fallbackMessage };
  }
  const classified = classifyInspectGhFailure({ exitCode: 0, stdout: "", stderr: errorMessages.join("\n"), timedOut: false });
  return { ok: false, transient: classified.transient, kind: classified.kind, message: classified.message };
}

function readHasMergeCommit(commits: z.infer<typeof CommitsSchema>): boolean | null {
  if (commits === null || commits === undefined) return null;
  if (commits.nodes.some((node) => node.commit.parents.totalCount > 1)) return true;
  return commits.pageInfo.hasNextPage ? null : false;
}

function readMergeQueueEntries(queue: z.infer<typeof MergeQueueSchema>): MergeQueueMember[] {
  const nodes = queue?.entries?.nodes ?? [];
  const members: MergeQueueMember[] = [];
  for (const node of nodes) {
    if (node?.pullRequest === null || node?.pullRequest === undefined) continue;
    const { id, number, headRefOid } = node.pullRequest;
    members.push({ prId: id, prNumber: number, position: node.position ?? null, state: node.state, ...(typeof headRefOid === "string" && headRefOid.length > 0 ? { headRefOid } : {}) });
  }
  return members;
}

function buildSnapshot(
  remote: string,
  repoSlug: string,
  repository: z.infer<typeof RepositorySchema>,
  pullRequest: z.infer<typeof PullRequestSchema>,
): PullRequestMergeStateSnapshot {
  const repoAllowedMethods = RepoAllowedMergeMethodsSchema.parse({
    allowRebaseMerge: repository.rebaseMergeAllowed,
    allowSquashMerge: repository.squashMergeAllowed,
    allowMergeCommit: repository.mergeCommitAllowed,
  });
  const rollup = pullRequest.statusCheckRollup ?? null;
  const requiresMergeQueue =
    pullRequest.isMergeQueueEnabled ||
    (pullRequest.mergeQueue !== null && pullRequest.mergeQueue !== undefined);
  const mergeQueueEntries = readMergeQueueEntries(pullRequest.mergeQueue);
  return {
    remote,
    repoSlug,
    prNumber: pullRequest.number,
    ...(typeof pullRequest.id === "string" && pullRequest.id.length > 0 ? { pullRequestId: pullRequest.id } : {}),
    url: pullRequest.url,
    state: pullRequest.state,
    headRefOid: pullRequest.headRefOid,
    baseRefName: pullRequest.baseRefName,
    requiresMergeQueue,
    isInMergeQueue: pullRequest.isInMergeQueue,
    mergeQueueEntry: pullRequest.mergeQueueEntry === null || pullRequest.mergeQueueEntry === undefined ? null : { state: pullRequest.mergeQueueEntry.state, position: pullRequest.mergeQueueEntry.position ?? null },
    ...(mergeQueueEntries.length > 0 ? { mergeQueueEntries } : {}),
    autoMergeRequest: pullRequest.autoMergeRequest === null || pullRequest.autoMergeRequest === undefined ? null : { enabledAt: pullRequest.autoMergeRequest.enabledAt, mergeMethod: pullRequest.autoMergeRequest.mergeMethod ?? null },
    repoAllowedMethods,
    autoMergeAllowed: repository.autoMergeAllowed,
    rollupState: rollup?.state ?? null,
    rollupMissing: rollup === null,
    failedChecks: rollup === null ? [] : extractFailedChecks(rollup),
    mergeable: pullRequest.mergeable,
    checkResults: readCheckResults(rollup?.contexts?.nodes ?? []),
    checksTruncated: rollup?.contexts?.pageInfo?.hasNextPage === true,
    queueMergeMethod: pullRequest.mergeQueue?.configuration?.mergeMethod ?? null,
    hasMergeCommit: readHasMergeCommit(pullRequest.commits),
  };
}

export function parseGraphqlMergeState(params: { readonly remote: string; readonly repoSlug: string; readonly stdout: string }): ParseGraphqlMergeStateResult {
  const trimmed = params.stdout.trim();
  if (trimmed.length === 0 || isHtmlOrNonJsonError(trimmed)) {
    return { ok: false, transient: true, kind: "transient_unavailable", message: trimmed.length > 0 ? trimmed.slice(0, 200) : "empty response from gh api graphql" };
  }
  let raw: unknown;
  try {
    raw = parseJson(trimmed, z.unknown());
  } catch (err: unknown) {
    if (err instanceof SyntaxError || err instanceof z.ZodError) {
      return { ok: false, transient: true, kind: "transient_unavailable", message: `invalid JSON from gh api graphql: ${err.message}` };
    }
    throw err;
  }
  const parsed = GraphqlResponseSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, transient: true, kind: "transient_unavailable", message: `unexpected GraphQL payload: ${parsed.error.issues[0]?.message ?? "invalid shape"}` };
  }
  const errorMessages = (parsed.data.errors ?? []).map((entry) => entry.message).filter((msg) => msg.length > 0);
  const repository = parsed.data.data?.repository;
  if (repository === null || repository === undefined) return missingGraphqlResult(errorMessages, `repository not found: ${params.repoSlug}`);
  if (repository.pullRequest === null || repository.pullRequest === undefined) return missingGraphqlResult(errorMessages, `pull request not found in ${params.repoSlug}`);
  return { ok: true, snapshot: buildSnapshot(params.remote, params.repoSlug, repository, repository.pullRequest) };
}

export type Recheck =
  | { readonly ok: true; readonly candidate?: MergeQueueMember }
  | { readonly ok: false; readonly why: "left_queue" | "head_changed" | "candidate_not_waiting" };

/**
 * The one check before anything is changed on GitHub (take out, send back, jump, send), made on the last
 * read before the change. `headCommit`: the commit that was verified, of the pull request the read is of.
 * `candidate`: the one about to be taken out so that it moves forward.
 */
export function recheckBeforeChange(read: PullRequestMergeStateSnapshot, headCommit: string | undefined, candidate?: number): Recheck {
  if (candidate !== undefined && !read.isInMergeQueue) return { ok: false, why: "left_queue" };
  const expected = headCommit?.trim().toLowerCase() ?? "";
  if (expected.length > 0 && expected !== read.headRefOid.trim().toLowerCase()) return { ok: false, why: "head_changed" };
  if (candidate === undefined) return { ok: true };
  const entries = read.mergeQueueEntries ?? [];
  const targetIdx = entries.findIndex((item) => item.prNumber === read.prNumber);
  const currentIdx = entries.findIndex((item) => item.prNumber === candidate);
  // Still ahead of the target, and its checks not started.
  const current = currentIdx < 0 || (targetIdx >= 0 && currentIdx >= targetIdx) ? undefined : entries[currentIdx];
  return current?.state === "QUEUED" ? { ok: true, candidate: current } : { ok: false, why: "candidate_not_waiting" };
}

export interface MergeCommandPlan {
  readonly ok: true;
  readonly argv: readonly string[];
  readonly mergeMethod?: MergeMethod;
  readonly autoMerge: boolean;
  readonly usedMergeQueue: boolean;
  readonly successOutcome: "queued" | "auto_merge_enabled" | "merged";
}

export function planPrMergeCommand(params: {
  readonly snapshot: PullRequestMergeStateSnapshot;
  readonly mergeMethod?: MergeMethod;
}): MergeCommandPlan | { readonly ok: false; readonly outcome: "method_not_allowed"; readonly message: string } {
  const { snapshot } = params;
  const checksReady = snapshot.rollupState !== null && snapshot.rollupState.toUpperCase() === "SUCCESS";
  const baseArgs = ["pr", "merge", String(snapshot.prNumber), "-R", snapshot.repoSlug];
  if (snapshot.requiresMergeQueue) {
    const argv = checksReady
      ? [...baseArgs, "--match-head-commit", snapshot.headRefOid]
      : [...baseArgs, "--auto", "--match-head-commit", snapshot.headRefOid];
    return { ok: true, argv, autoMerge: !checksReady, usedMergeQueue: true, successOutcome: checksReady ? "queued" : "auto_merge_enabled" };
  }
  const inferred = inferProjectMergeMethod(snapshot.repoAllowedMethods, params.mergeMethod);
  if (!inferred.ok) return { ok: false, outcome: "method_not_allowed", message: inferred.error };
  const autoMerge = !checksReady && snapshot.autoMergeAllowed;
  const argv = [...baseArgs, `--${inferred.method}`, ...(autoMerge ? ["--auto"] : []), "--match-head-commit", snapshot.headRefOid];
  return { ok: true, argv, mergeMethod: inferred.method, autoMerge, usedMergeQueue: false, successOutcome: autoMerge ? "auto_merge_enabled" : "merged" };
}

const RUNNING_QUEUE_STATES: ReadonlySet<string> = new Set(["LOCKED", "AWAITING_CHECKS", "MERGEABLE"]);
const RATE_LIMIT_RE = /\bHTTP 429\b|\bsecondary rate limit\b|\brate limit\b|\babuse detection\b/iu;

export function isQueueEntryRunning(state: string): boolean {
  return RUNNING_QUEUE_STATES.has(state.toUpperCase());
}

export function isRateLimitError(text: string): boolean {
  return RATE_LIMIT_RE.test(text);
}

export function buildDequeuePullRequestArgv(pullRequestId: string): readonly string[] {
  const query = "mutation($id: ID!) { dequeuePullRequest(input: { id: $id }) { mergeQueueEntry { position state } } }";
  return ["api", "graphql", "-f", `query=${query}`, "-f", `id=${pullRequestId}`];
}

export function buildEnqueuePullRequestArgv(
  pullRequestId: string,
  jump?: boolean,
  expectedHeadOid?: string,
): readonly string[] {
  const head = expectedHeadOid !== undefined && expectedHeadOid.length > 0 ? expectedHeadOid : null;
  const declared = ["$pullRequestId: ID!", ...(jump === true ? ["$jump: Boolean!"] : []), ...(head === null ? [] : ["$expectedHeadOid: GitObjectID!"])];
  const input = ["pullRequestId: $pullRequestId", ...(jump === true ? ["jump: $jump"] : []), ...(head === null ? [] : ["expectedHeadOid: $expectedHeadOid"])];
  const query = `mutation(${declared.join(", ")}) { enqueuePullRequest(input: { ${input.join(", ")} }) { mergeQueueEntry { position state } } }`;
  return [
    "api", "graphql", "-f", `query=${query}`, "-f", `pullRequestId=${pullRequestId}`,
    ...(jump === true ? ["-F", "jump=true"] : []),
    ...(head === null ? [] : ["-f", `expectedHeadOid=${head}`]),
  ];
}

export function evaluateMergePollState(inspected: InspectPullRequestMergeStateResult): MergePollStateResult {
  if (!inspected.ok) return { verdict: "unknown", reason: inspected.kind, message: inspected.message };
  if (inspected.state === "MERGED") return { verdict: "merged", url: inspected.url, headRefOid: inspected.headRefOid };
  if (inspected.state === "CLOSED") return { verdict: "closed", url: inspected.url, headRefOid: inspected.headRefOid };
  if (inspected.isInMergeQueue || inspected.autoMergeRequest !== null) {
    return { verdict: "waiting", url: inspected.url, headRefOid: inspected.headRefOid, isInMergeQueue: inspected.isInMergeQueue, autoMergeEnabled: inspected.autoMergeRequest !== null, mergeQueueEntry: inspected.mergeQueueEntry };
  }
  return { verdict: "ejected", url: inspected.url, headRefOid: inspected.headRefOid, failedChecks: inspected.failedChecks };
}
