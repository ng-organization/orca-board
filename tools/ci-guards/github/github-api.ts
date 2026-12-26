import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { formatUnknownError } from "../../quality/check-shared.ts";
import type { FetchLike, RepoSlug } from "../../quality/stopgap-github.ts";
import type { ChangedFileEntry, LinkedIssueRecord } from "../pr-policy/policy.ts";

const GitHubErrorSchema = z.object({ message: z.string().min(1) });
const GitHubLabelSchema = z.object({ name: z.string() });

const GitHubIssueWithLabelsSchema = z.object({
  number: z.number().int().positive(),
  state: z.enum(["open", "closed"]),
  title: z.string(),
  labels: z.array(GitHubLabelSchema),
  pull_request: z.record(z.string(), z.unknown()).optional(),
});

const GitHubPullRequestSchema = z.object({
  number: z.number().int().positive(),
  body: z.string().nullable(),
  merged: z.boolean().optional(),
  state: z.enum(["open", "closed"]).optional(),
  draft: z.boolean().optional(),
  changed_files: z.number().int().nonnegative().optional(),
  base: z.object({ sha: z.string().min(7), ref: z.string().min(1) }),
  head: z.object({ sha: z.string().min(7), ref: z.string().min(1) }),
});

const GitHubPullFileSchema = z.object({
  filename: z.string().min(1),
  status: z.enum([
    "added",
    "removed",
    "modified",
    "renamed",
    "copied",
    "changed",
    "unchanged",
  ]),
  previous_filename: z.string().min(1).optional(),
});

const GitHubCompareSchema = z.object({
  merge_base_commit: z.object({ sha: z.string().min(7) }),
});

const GitHubContentFileSchema = z.object({
  type: z.literal("file"),
  encoding: z.literal("base64"),
  content: z.string(),
});

export interface PullRequestDetails {
  readonly number: number;
  readonly body: string;
  readonly merged: boolean;
  /** 合掉的也算关掉。 */
  readonly closed: boolean;
  readonly draft: boolean;
  readonly changedFilesCount: number | null;
  readonly baseSha: string;
  readonly baseRef: string;
  readonly headSha: string;
  readonly headRef: string;
}

export interface PullRequestFilesResult {
  readonly changedFiles: readonly ChangedFileEntry[];
  readonly packageJsonRefMap: ReadonlyMap<
    string,
    { readonly basePath: string | null; readonly headPath: string | null }
  >;
  readonly pnpmWorkspaceRefs: {
    readonly basePath: string | null;
    readonly headPath: string | null;
  } | null;
}

export interface GitHubApiClientOptions {
  readonly repo: RepoSlug;
  readonly token: string;
  readonly fetchImpl?: FetchLike;
}

export function repoApiBase(repo: RepoSlug): string {
  return `https://api.github.com/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`;
}

export function extractApiErrorSuffix(rawBody: string): string {
  try {
    return `（${parseJson(rawBody, GitHubErrorSchema).message}）`;
  } catch (err: unknown) {
    if (err instanceof SyntaxError || err instanceof z.ZodError) {
      return "";
    }
    throw err;
  }
}

export async function githubRequestText(
  options: GitHubApiClientOptions,
  url: string,
  method: "GET" | "POST" = "GET",
  jsonBody?: unknown,
): Promise<{ readonly status: number; readonly ok: boolean; readonly body: string }> {
  const fetchFn = options.fetchImpl ?? fetch;
  const response = await fetchFn(url, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${options.token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "orca-board-ci-guards",
      ...(jsonBody === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(jsonBody === undefined ? {} : { body: JSON.stringify(jsonBody) }),
    signal: AbortSignal.timeout(15_000),
  });
  return { status: response.status, ok: response.ok, body: await response.text() };
}

export async function fetchPullRequestDetails(
  options: GitHubApiClientOptions,
  prNumber: number,
): Promise<PullRequestDetails> {
  const url = `${repoApiBase(options.repo)}/pulls/${String(prNumber)}`;
  const res = await githubRequestText(options, url);
  if (!res.ok) {
    throw new Error(
      `拉取 PR #${String(prNumber)} 信息失败：HTTP ${String(res.status)}${extractApiErrorSuffix(res.body)}`,
    );
  }
  const parsed = parseJson(res.body, GitHubPullRequestSchema);
  return {
    number: parsed.number,
    body: parsed.body ?? "",
    merged: parsed.merged ?? false,
    closed: parsed.state === "closed",
    draft: parsed.draft ?? false,
    changedFilesCount: parsed.changed_files ?? null,
    baseSha: parsed.base.sha,
    baseRef: parsed.base.ref,
    headSha: parsed.head.sha,
    headRef: parsed.head.ref,
  };
}

export async function fetchIssueDetails(
  options: GitHubApiClientOptions,
  issueNumber: number,
): Promise<LinkedIssueRecord> {
  const url = `${repoApiBase(options.repo)}/issues/${String(issueNumber)}`;
  let res: { readonly status: number; readonly ok: boolean; readonly body: string };
  try {
    res = await githubRequestText(options, url);
  } catch (err: unknown) {
    return { kind: "error", number: issueNumber, reason: `网络请求失败：${formatUnknownError(err)}` };
  }
  if (res.status === 404 || res.status === 410) {
    return { kind: "not_found", number: issueNumber };
  }
  if (!res.ok) {
    return {
      kind: "error",
      number: issueNumber,
      reason: `GitHub 接口返回 HTTP ${String(res.status)}${extractApiErrorSuffix(res.body)}`,
    };
  }
  try {
    const parsed = parseJson(res.body, GitHubIssueWithLabelsSchema);
    if (parsed.pull_request !== undefined) {
      return { kind: "pull_request", number: issueNumber, title: parsed.title };
    }
    return {
      kind: "issue",
      number: parsed.number,
      state: parsed.state,
      title: parsed.title,
      labels: parsed.labels.map((label) => label.name),
    };
  } catch (err: unknown) {
    return { kind: "error", number: issueNumber, reason: `工单响应校验失败：${formatUnknownError(err)}` };
  }
}

interface PrFileTrackingAcc {
  readonly changedFiles: ChangedFileEntry[];
  readonly packageJsonRefMap: Map<
    string,
    { readonly basePath: string | null; readonly headPath: string | null }
  >;
  pnpmWorkspaceRefs: {
    readonly basePath: string | null;
    readonly headPath: string | null;
  } | null;
}

const WORKSPACE_PKG_RE = /^(?:apps|packages)\/[^/]+\/package\.json$/u;

function recordPathRefs(
  filePath: string,
  basePath: string | null,
  headPath: string | null,
  acc: PrFileTrackingAcc,
): void {
  if (WORKSPACE_PKG_RE.test(filePath)) {
    acc.packageJsonRefMap.set(filePath, { basePath, headPath });
  }
  if (filePath === "pnpm-workspace.yaml") {
    acc.pnpmWorkspaceRefs = { basePath, headPath };
  }
}

function recordPrApiFile(
  file: z.infer<typeof GitHubPullFileSchema>,
  acc: PrFileTrackingAcc,
): void {
  if (file.status === "renamed" && file.previous_filename !== undefined) {
    acc.changedFiles.push({ path: file.previous_filename, status: "deleted" });
    acc.changedFiles.push({ path: file.filename, status: "added" });
    recordPathRefs(file.previous_filename, file.previous_filename, null, acc);
    recordPathRefs(file.filename, null, file.filename, acc);
    return;
  }

  const status: ChangedFileEntry["status"] =
    file.status === "added" || file.status === "copied"
      ? "added"
      : file.status === "removed"
        ? "deleted"
        : "modified";
  acc.changedFiles.push({ path: file.filename, status });
  recordPathRefs(
    file.filename,
    status === "added" ? null : file.filename,
    status === "deleted" ? null : file.filename,
    acc,
  );
}

export async function fetchPullRequestFiles(
  options: GitHubApiClientOptions,
  prNumber: number,
  expectedCount: number | null,
): Promise<PullRequestFilesResult> {
  const acc: PrFileTrackingAcc = {
    changedFiles: [],
    packageJsonRefMap: new Map(),
    pnpmWorkspaceRefs: null,
  };
  let totalRawItems = 0;

  for (let page = 1; page <= 30; page += 1) {
    const url = `${repoApiBase(options.repo)}/pulls/${String(prNumber)}/files?per_page=100&page=${String(page)}`;
    const res = await githubRequestText(options, url);
    if (!res.ok) {
      throw new Error(
        `拉取 PR #${String(prNumber)} 变更文件列表失败：HTTP ${String(res.status)}${extractApiErrorSuffix(res.body)}`,
      );
    }
    const items = parseJson(res.body, z.array(GitHubPullFileSchema));
    totalRawItems += items.length;
    for (const item of items) {
      recordPrApiFile(item, acc);
    }
    if (items.length < 100) {
      break;
    }
  }

  if (expectedCount !== null && totalRawItems < expectedCount) {
    throw new Error(
      `PR #${String(prNumber)} 共变更 ${String(expectedCount)} 个文件，但 API 仅返回 ${String(totalRawItems)} 个（超过分页上限），无法完整核对受保护文件。`,
    );
  }
  return {
    changedFiles: acc.changedFiles,
    packageJsonRefMap: acc.packageJsonRefMap,
    pnpmWorkspaceRefs: acc.pnpmWorkspaceRefs,
  };
}

export async function fetchCompareMergeBase(
  options: GitHubApiClientOptions,
  baseSha: string,
  headSha: string,
): Promise<string> {
  const url = `${repoApiBase(options.repo)}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(headSha)}`;
  const res = await githubRequestText(options, url);
  if (!res.ok) {
    throw new Error(`查询 merge-base 失败：HTTP ${String(res.status)}${extractApiErrorSuffix(res.body)}`);
  }
  return parseJson(res.body, GitHubCompareSchema).merge_base_commit.sha;
}

export async function fetchFileContentAtRef(
  options: GitHubApiClientOptions,
  filePath: string,
  refSha: string,
): Promise<string | null> {
  const encodedPath = filePath.split("/").map((s) => encodeURIComponent(s)).join("/");
  const url = `${repoApiBase(options.repo)}/contents/${encodedPath}?ref=${encodeURIComponent(refSha)}`;
  const res = await githubRequestText(options, url);
  if (res.status === 404) {
    return null;
  }
  if (!res.ok) {
    throw new Error(`读取 ${filePath}@${refSha} 失败：HTTP ${String(res.status)}${extractApiErrorSuffix(res.body)}`);
  }
  const parsed = parseJson(res.body, GitHubContentFileSchema);
  const rawBuffer = Buffer.from(parsed.content.replace(/\s+/gu, ""), "base64");
  return new TextDecoder("utf-8", { fatal: true }).decode(rawBuffer);
}
