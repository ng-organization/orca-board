import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { formatUnknownError } from "../../quality/check-shared.ts";
import {
  extractApiErrorSuffix,
  fetchCompareMergeBase,
  fetchFileContentAtRef,
  githubRequestText,
  repoApiBase,
  type GitHubApiClientOptions,
  type PullRequestFilesResult,
} from "./github-api.ts";
import type {
  PackageJsonDiffInput,
  PnpmWorkspaceDiffInput,
} from "../pr-policy/policy.ts";

const GitHubOpenPrListItemSchema = z.object({
  number: z.number().int().positive(),
  body: z.string().nullable(),
  head: z.object({ sha: z.string().min(7) }),
});

const GitHubWorkflowRunSchema = z.object({
  id: z.number().int().positive(),
  name: z.string().nullable().optional(),
  path: z.string().optional(),
  event: z.string(),
  status: z.string().nullable(),
  conclusion: z.string().nullable().optional(),
  head_sha: z.string(),
  run_attempt: z.number().int().positive().optional(),
  run_started_at: z.string().nullable().optional(),
});

const GitHubWorkflowRunsResponseSchema = z.object({
  workflow_runs: z.array(GitHubWorkflowRunSchema),
});

const GitHubWorkflowJobStepSchema = z.object({
  name: z.string(),
  status: z.string().nullable().optional(),
  conclusion: z.string().nullable().optional(),
});

const GitHubWorkflowJobSchema = z.object({
  id: z.number().int().positive(),
  name: z.string(),
  status: z.string().nullable(),
  conclusion: z.string().nullable().optional(),
  steps: z.array(GitHubWorkflowJobStepSchema).optional(),
});

const GitHubWorkflowJobsResponseSchema = z.object({
  total_count: z.number().int().nonnegative().optional(),
  jobs: z.array(GitHubWorkflowJobSchema),
});

const GitHubCommentSchema = z.object({
  body: z.string().nullable(),
  user: z.object({ login: z.string() }).nullable(),
});

/** 工作流用 GITHUB_TOKEN 留言时的署名。 */
const WORKFLOW_BOT_LOGIN = "github-actions[bot]";

export interface OpenPullRequestSummary {
  readonly number: number;
  readonly body: string;
  readonly headSha: string;
}

export interface WorkflowRunSummary {
  readonly id: number;
  readonly name: string;
  readonly path: string;
  readonly event: string;
  readonly status: string;
  /** 结束时的结果，例如 cancelled；还没结束时为 null。 */
  readonly conclusion: string | null;
  readonly headSha: string;
  readonly attempt: number;
  /** 最近一次跑起来的时间（重跑会更新）；GitHub 没给或读不懂时为 null。 */
  readonly startedAtMs: number | null;
}

interface WorkflowJobStepSummary {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
}

export interface WorkflowJobSummary {
  readonly id: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly steps: readonly WorkflowJobStepSummary[];
}

export type WorkflowRunAction = "cancel" | "force-cancel" | "rerun";

export interface GitHubActionResult {
  readonly ok: boolean;
  readonly message: string;
}

function toWorkflowRunSummary(
  run: z.infer<typeof GitHubWorkflowRunSchema>,
): WorkflowRunSummary {
  const startedAtMs = Date.parse(run.run_started_at ?? "");
  return {
    id: run.id,
    name: run.name ?? "",
    path: run.path ?? "",
    event: run.event,
    status: run.status ?? "",
    conclusion: run.conclusion ?? null,
    headSha: run.head_sha,
    attempt: run.run_attempt ?? 1,
    startedAtMs: Number.isNaN(startedAtMs) ? null : startedAtMs,
  };
}

async function fetchAllPages<T>(params: {
  readonly client: GitHubApiClientOptions;
  readonly path: string;
  readonly itemSchema: z.ZodType<T>;
  readonly what: string;
}): Promise<readonly T[]> {
  const results: T[] = [];
  const separator = params.path.includes("?") ? "&" : "?";
  for (let page = 1; page <= 10; page += 1) {
    const url = `${repoApiBase(params.client.repo)}${params.path}${separator}per_page=100&page=${String(page)}`;
    const res = await githubRequestText(params.client, url);
    if (!res.ok) {
      throw new Error(
        `${params.what}失败：HTTP ${String(res.status)}${extractApiErrorSuffix(res.body)}`,
      );
    }
    const items = parseJson(res.body, z.array(params.itemSchema));
    results.push(...items);
    if (items.length < 100) {
      break;
    }
  }
  return results;
}

export async function listOpenPullRequests(
  options: GitHubApiClientOptions,
): Promise<readonly OpenPullRequestSummary[]> {
  const items = await fetchAllPages({
    client: options,
    path: "/pulls?state=open",
    itemSchema: GitHubOpenPrListItemSchema,
    what: "列出未关闭 PR ",
  });
  return items.map((item) => ({
    number: item.number,
    body: item.body ?? "",
    headSha: item.head.sha,
  }));
}

/** 只取工作流机器人自己发的：仓库公开，别人的留言不能当作机器人说过。 */
export async function listWorkflowBotComments(
  options: GitHubApiClientOptions,
  prNumber: number,
): Promise<readonly string[]> {
  const comments = await fetchAllPages({
    client: options,
    path: `/issues/${String(prNumber)}/comments`,
    itemSchema: GitHubCommentSchema,
    what: `读取 PR #${String(prNumber)} 的留言`,
  });
  return comments
    .filter((comment) => comment.user?.login === WORKFLOW_BOT_LOGIN)
    .map((comment) => comment.body ?? "");
}

export async function listWorkflowRunsForHeadSha(
  options: GitHubApiClientOptions,
  headSha: string,
): Promise<readonly WorkflowRunSummary[]> {
  const url = `${repoApiBase(options.repo)}/actions/runs?head_sha=${encodeURIComponent(headSha)}&per_page=50`;
  const res = await githubRequestText(options, url);
  if (!res.ok) {
    throw new Error(
      `查询提交 ${headSha} 的工作流记录失败：HTTP ${String(res.status)}${extractApiErrorSuffix(res.body)}`,
    );
  }
  const parsed = parseJson(res.body, GitHubWorkflowRunsResponseSchema);
  return parsed.workflow_runs.map(toWorkflowRunSummary);
}

export async function getWorkflowRun(
  options: GitHubApiClientOptions,
  runId: number,
): Promise<WorkflowRunSummary> {
  const url = `${repoApiBase(options.repo)}/actions/runs/${String(runId)}`;
  const res = await githubRequestText(options, url);
  if (!res.ok) {
    throw new Error(
      `查询工作流 run ${String(runId)} 状态失败：HTTP ${String(res.status)}${extractApiErrorSuffix(res.body)}`,
    );
  }
  return toWorkflowRunSummary(parseJson(res.body, GitHubWorkflowRunSchema));
}

export async function listWorkflowRunJobs(
  options: GitHubApiClientOptions,
  runId: number,
): Promise<readonly WorkflowJobSummary[]> {
  const url = `${repoApiBase(options.repo)}/actions/runs/${String(runId)}/jobs?per_page=100`;
  const res = await githubRequestText(options, url);
  if (!res.ok) {
    throw new Error(
      `查询工作流 run ${String(runId)} 的任务失败：HTTP ${String(res.status)}${extractApiErrorSuffix(res.body)}`,
    );
  }
  const parsed = parseJson(res.body, GitHubWorkflowJobsResponseSchema);
  return parsed.jobs.map((job) => ({
    id: job.id,
    name: job.name,
    status: job.status ?? "",
    conclusion: job.conclusion ?? null,
    steps: (job.steps ?? []).map((step) => ({
      name: step.name,
      status: step.status ?? "",
      conclusion: step.conclusion ?? null,
    })),
  }));
}

async function postToRepo(
  options: GitHubApiClientOptions,
  path: string,
  jsonBody?: unknown,
): Promise<GitHubActionResult & { readonly status: number | null }> {
  try {
    const url = `${repoApiBase(options.repo)}${path}`;
    const res = await githubRequestText(options, url, "POST", jsonBody);
    const message = `HTTP ${String(res.status)}${extractApiErrorSuffix(res.body)}`;
    return { ok: res.ok, status: res.status, message };
  } catch (err: unknown) {
    return { ok: false, status: null, message: formatUnknownError(err) };
  }
}

/** 取消、强制取消或重跑一遍检查。没成功（包括连不上）都如实放进返回值，由调用方决定怎么办。 */
export async function requestWorkflowRunAction(
  options: GitHubApiClientOptions,
  runId: number,
  action: WorkflowRunAction,
): Promise<GitHubActionResult> {
  const res = await postToRepo(options, `/actions/runs/${String(runId)}/${action}`);
  // 取消时回 409 表示那遍已经结束，正是取消想要的结果；重跑回 409 则是真的没跑起来。
  const alreadyEnded = action !== "rerun" && res.status === 409;
  return { ok: res.ok || alreadyEnded, message: res.message };
}

/**
 * 在 PR 上留言（GitHub 把 PR 当工单，走工单留言的接口）。
 * 不用台账的 createIssueComment：它还要读懂回复里的正文，读不懂就把已经留上的言报成失败。
 */
export function postPullRequestComment(
  options: GitHubApiClientOptions,
  prNumber: number,
  body: string,
): Promise<GitHubActionResult> {
  return postToRepo(options, `/issues/${String(prNumber)}/comments`, { body });
}

async function fetchRefPairContent(params: {
  readonly client: GitHubApiClientOptions;
  readonly basePath: string | null;
  readonly headPath: string | null;
  readonly mergeBaseSha: string;
  readonly headSha: string;
}): Promise<{ readonly baseContent: string | null; readonly headContent: string | null }> {
  const [baseContent, headContent] = await Promise.all([
    params.basePath === null
      ? Promise.resolve(null)
      : fetchFileContentAtRef(params.client, params.basePath, params.mergeBaseSha),
    params.headPath === null
      ? Promise.resolve(null)
      : fetchFileContentAtRef(params.client, params.headPath, params.headSha),
  ]);
  return { baseContent, headContent };
}

export async function fetchApiFieldDiffs(params: {
  readonly client: GitHubApiClientOptions;
  readonly baseSha: string;
  readonly headSha: string;
  readonly filesRes: PullRequestFilesResult;
}): Promise<{
  readonly packageJsonDiffs: ReadonlyMap<string, PackageJsonDiffInput>;
  readonly pnpmWorkspaceDiff: PnpmWorkspaceDiffInput | null;
}> {
  const packageJsonDiffs = new Map<string, PackageJsonDiffInput>();
  if (
    params.filesRes.packageJsonRefMap.size === 0 &&
    params.filesRes.pnpmWorkspaceRefs === null
  ) {
    return { packageJsonDiffs, pnpmWorkspaceDiff: null };
  }
  const mergeBaseSha = await fetchCompareMergeBase(
    params.client,
    params.baseSha,
    params.headSha,
  );
  for (const [path, refs] of params.filesRes.packageJsonRefMap.entries()) {
    const contents = await fetchRefPairContent({
      client: params.client,
      basePath: refs.basePath,
      headPath: refs.headPath,
      mergeBaseSha,
      headSha: params.headSha,
    });
    packageJsonDiffs.set(path, { path, ...contents });
  }
  const wsRefs = params.filesRes.pnpmWorkspaceRefs;
  const pnpmWorkspaceDiff =
    wsRefs === null
      ? null
      : await fetchRefPairContent({
          client: params.client,
          basePath: wsRefs.basePath,
          headPath: wsRefs.headPath,
          mergeBaseSha,
          headSha: params.headSha,
        });
  return { packageJsonDiffs, pnpmWorkspaceDiff };
}
