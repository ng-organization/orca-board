import { parseJson } from "@orca-board/contract";
import { formatUnknownError } from "../../quality/check-shared.ts";
import type { FetchLike, RepoSlug } from "../../quality/stopgap-github.ts";
import { extractApiErrorSuffix } from "../github/github-api.ts";
import {
  GRAPHQL_PAGE_SIZE,
  IN_FLIGHT_STATUSES,
  MAX_GRAPHQL_PAGES,
  MAX_REST_PAGES,
  MergeGroupRunsPageSchema,
  MergeQueueResponseSchema,
  REST_PER_PAGE,
  classifyInFlightRuns,
  matchesTargetBranch,
  parseMergeQueuePageShas,
  resolveSameOriginNextUrl,
  toInFlightRun,
  type CancelFailure,
  type CleanupOutcome,
  type InFlightRun,
} from "./cleanup-policy.ts";

const MERGE_QUEUE_QUERY = `
query($owner: String!, $repo: String!, $branch: String!, $first: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    mergeQueue(branch: $branch) {
      entries(first: $first, after: $after) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          headCommit {
            oid
          }
        }
      }
    }
  }
}
`;

interface MergeQueueClientOptions {
  readonly repo: RepoSlug;
  readonly token: string;
  readonly apiBase: string;
  readonly graphqlUrl: string;
  readonly fetchImpl?: FetchLike;
}

export interface CleanupParams {
  readonly client: MergeQueueClientOptions;
  readonly branch: string;
  readonly currentRunId: number | null;
  readonly protectSha: string | null;
  readonly graceSeconds: number;
  readonly nowMs?: number;
}

interface HttpResult {
  readonly status: number;
  readonly ok: boolean;
  readonly body: string;
  readonly linkHeader: string | null;
}

function normalizeBaseUrl(rawUrl: string): string {
  return rawUrl.replace(/\/+$/u, "");
}

function githubHeaders(token: string, jsonBody: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "orca-board-merge-queue-cleanup",
  };
  if (jsonBody) {
    headers["Content-Type"] = "application/json";
  }
  return headers;
}

async function sendGitHubRequest(
  client: MergeQueueClientOptions,
  url: string,
  method: "GET" | "POST",
  body?: string,
): Promise<HttpResult> {
  const fetchFn = client.fetchImpl ?? fetch;
  const response = await fetchFn(url, {
    method,
    headers: githubHeaders(client.token, body !== undefined),
    ...(body !== undefined ? { body } : {}),
    signal: AbortSignal.timeout(15_000),
  });
  return {
    status: response.status,
    ok: response.ok,
    body: await response.text(),
    linkHeader: response.headers.get("link"),
  };
}

async function fetchActiveMergeQueueShas(
  client: MergeQueueClientOptions,
  branch: string,
): Promise<ReadonlySet<string>> {
  const activeShas = new Set<string>();
  const seenCursors = new Set<string>();
  let after: string | null = null;

  for (let page = 1; page <= MAX_GRAPHQL_PAGES; page += 1) {
    const payload = JSON.stringify({
      query: MERGE_QUEUE_QUERY,
      variables: {
        owner: client.repo.owner,
        repo: client.repo.repo,
        branch,
        first: GRAPHQL_PAGE_SIZE,
        after,
      },
    });
    const res = await sendGitHubRequest(client, client.graphqlUrl, "POST", payload);
    if (!res.ok) {
      throw new Error(
        `GraphQL 查询分支 ${branch} 的合并队列失败：HTTP ${String(res.status)}${extractApiErrorSuffix(res.body)}`,
      );
    }
    const pageInfo = parseMergeQueuePageShas(parseJson(res.body, MergeQueueResponseSchema));
    for (const sha of pageInfo.shas) {
      activeShas.add(sha);
    }
    if (!pageInfo.hasNextPage) {
      return activeShas;
    }
    if (pageInfo.endCursor === null || pageInfo.endCursor.length === 0) {
      throw new Error("GraphQL 合并队列分页 hasNextPage 为 true 但缺少 endCursor，按 fail-safe 终止清理。");
    }
    if (seenCursors.has(pageInfo.endCursor)) {
      throw new Error(`GraphQL 合并队列分页游标重复（${pageInfo.endCursor}），按 fail-safe 终止清理。`);
    }
    seenCursors.add(pageInfo.endCursor);
    after = pageInfo.endCursor;
  }

  throw new Error(
    `GraphQL 合并队列分页超过上限（${String(MAX_GRAPHQL_PAGES)} 页），结果可能不完整；按 fail-safe 终止清理。`,
  );
}

async function listRunsForStatus(
  client: MergeQueueClientOptions,
  status: string,
): Promise<readonly InFlightRun[]> {
  const base = normalizeBaseUrl(client.apiBase);
  const owner = encodeURIComponent(client.repo.owner);
  const repo = encodeURIComponent(client.repo.repo);
  const runs: InFlightRun[] = [];
  let nextUrl =
    `${base}/repos/${owner}/${repo}/actions/runs?event=merge_group&status=${encodeURIComponent(status)}&per_page=${String(REST_PER_PAGE)}&page=1`;

  for (let page = 1; page <= MAX_REST_PAGES; page += 1) {
    const res = await sendGitHubRequest(client, nextUrl, "GET");
    if (!res.ok) {
      throw new Error(
        `列出 status=${status} 的 merge_group 运行失败：HTTP ${String(res.status)}${extractApiErrorSuffix(res.body)}`,
      );
    }
    const parsed = parseJson(res.body, MergeGroupRunsPageSchema);
    for (const item of parsed.workflow_runs) {
      runs.push(toInFlightRun(item));
    }
    const linkNext = resolveSameOriginNextUrl(res.linkHeader, base);
    if (linkNext !== null) {
      nextUrl = linkNext;
    } else if (res.linkHeader === null && parsed.workflow_runs.length === REST_PER_PAGE) {
      nextUrl = `${base}/repos/${owner}/${repo}/actions/runs?event=merge_group&status=${encodeURIComponent(status)}&per_page=${String(REST_PER_PAGE)}&page=${String(page + 1)}`;
    } else {
      return runs;
    }
  }

  throw new Error(
    `列出 status=${status} 的 merge_group 运行超过分页上限（${String(MAX_REST_PAGES)} 页），按 fail-safe 终止清理。`,
  );
}

async function listInFlightMergeGroupRuns(
  client: MergeQueueClientOptions,
  branch: string,
): Promise<readonly InFlightRun[]> {
  const byId = new Map<number, InFlightRun>();
  for (const status of IN_FLIGHT_STATUSES) {
    const runs = await listRunsForStatus(client, status);
    for (const run of runs) {
      if (run.event !== "merge_group" || run.status === "completed") {
        continue;
      }
      if (!matchesTargetBranch(run.headBranch, branch)) {
        continue;
      }
      byId.set(run.id, run);
    }
  }
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

async function cancelWorkflowRunById(
  client: MergeQueueClientOptions,
  runId: number,
): Promise<
  | { readonly kind: "cancelled" }
  | { readonly kind: "already_completed" }
  | { readonly kind: "failed"; readonly failure: CancelFailure }
> {
  const base = normalizeBaseUrl(client.apiBase);
  const owner = encodeURIComponent(client.repo.owner);
  const repo = encodeURIComponent(client.repo.repo);
  const url = `${base}/repos/${owner}/${repo}/actions/runs/${String(runId)}/cancel`;
  let res: HttpResult;
  try {
    res = await sendGitHubRequest(client, url, "POST");
  } catch (err: unknown) {
    return {
      kind: "failed",
      failure: {
        runId,
        status: 0,
        message: `网络请求或超时失败（${formatUnknownError(err)}）`,
      },
    };
  }
  if (res.status === 409) {
    return { kind: "already_completed" };
  }
  if (res.ok) {
    return { kind: "cancelled" };
  }
  return {
    kind: "failed",
    failure: {
      runId,
      status: res.status,
      message: `HTTP ${String(res.status)}${extractApiErrorSuffix(res.body)}`,
    },
  };
}

export async function runMergeQueueCleanup(
  params: CleanupParams,
): Promise<CleanupOutcome> {
  const activeShas = await fetchActiveMergeQueueShas(params.client, params.branch);
  const inFlightRuns = await listInFlightMergeGroupRuns(params.client, params.branch);
  const classification = classifyInFlightRuns(inFlightRuns, {
    activeShas,
    currentRunId: params.currentRunId,
    protectSha: params.protectSha,
    graceSeconds: params.graceSeconds,
    nowMs: params.nowMs ?? Date.now(),
  });

  const cancelledRunIds: number[] = [];
  const alreadyCompletedRunIds: number[] = [];
  const failedCancels: CancelFailure[] = [];

  for (const run of classification.staleRuns) {
    const cancelRes = await cancelWorkflowRunById(params.client, run.id);
    switch (cancelRes.kind) {
      case "cancelled":
        cancelledRunIds.push(run.id);
        break;
      case "already_completed":
        alreadyCompletedRunIds.push(run.id);
        break;
      case "failed":
        failedCancels.push(cancelRes.failure);
        break;
    }
  }

  return {
    branch: params.branch,
    activeShaCount: activeShas.size,
    scannedInFlightCount: inFlightRuns.length,
    skippedProtectedCount: classification.skippedRuns.length,
    cancelledRunIds,
    alreadyCompletedRunIds,
    failedCancels,
  };
}
