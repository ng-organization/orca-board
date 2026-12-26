import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { formatUnknownError, runCommandBuffer } from "./check-shared.ts";

export const RepoSlugSchema = z.object({
  owner: z.string().regex(/^[A-Za-z0-9_.-]+$/),
  repo: z.string().regex(/^[A-Za-z0-9_.-]+$/),
});

export type RepoSlug = z.infer<typeof RepoSlugSchema>;

export const AuthTokenSchema = z.string().trim().min(1);

export const GitHubIssueApiSchema = z.object({
  number: z.number().int().positive(),
  state: z.enum(["open", "closed"]),
  title: z.string(),
  pull_request: z.record(z.string(), z.unknown()).optional(),
});

const GitHubErrorBodySchema = z.object({
  message: z.string().min(1),
});

const RawCommandTextSchema = z.string().trim().min(1);

export type IssueLookupOutcome =
  | { readonly kind: "open"; readonly title: string }
  | { readonly kind: "closed"; readonly title: string }
  | { readonly kind: "not_found" }
  | { readonly kind: "pull_request"; readonly title: string }
  | { readonly kind: "error"; readonly reason: string };

export type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export function parseGitHubRepoSlug(rawInput: string): RepoSlug {
  const cleaned = RawCommandTextSchema.parse(rawInput);

  const shorthandMatch = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(cleaned);
  if (shorthandMatch !== null) {
    const owner = shorthandMatch[1];
    const repo = shorthandMatch[2]?.replace(/\.git$/, "");
    return RepoSlugSchema.parse({ owner, repo });
  }

  const httpsOrSshUrlMatch =
    /^(?:https:\/\/|ssh:\/\/git@)github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(
      cleaned,
    );
  if (httpsOrSshUrlMatch !== null) {
    return RepoSlugSchema.parse({
      owner: httpsOrSshUrlMatch[1],
      repo: httpsOrSshUrlMatch[2],
    });
  }

  const scpLikeMatch = /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/.exec(
    cleaned,
  );
  if (scpLikeMatch !== null) {
    return RepoSlugSchema.parse({
      owner: scpLikeMatch[1],
      repo: scpLikeMatch[2],
    });
  }

  throw new Error(`无法从 "${cleaned}" 解析出 GitHub 仓库 owner/repo`);
}

function tryExtractGitHubErrorMessage(rawBody: string): string | null {
  try {
    return parseJson(rawBody, GitHubErrorBodySchema).message;
  } catch (err: unknown) {
    if (err instanceof SyntaxError || err instanceof z.ZodError) {
      return null;
    }
    throw err;
  }
}

function parseIssueResponseBody(
  rawBody: string,
  expectedIssueNumber: number,
): IssueLookupOutcome {
  try {
    const parsed = parseJson(rawBody, GitHubIssueApiSchema);
    if (parsed.number !== expectedIssueNumber) {
      return {
        kind: "error",
        reason: `GitHub 返回的编号 #${String(parsed.number)} 与请求的 #${String(expectedIssueNumber)} 不一致`,
      };
    }
    if (parsed.pull_request !== undefined) {
      return { kind: "pull_request", title: parsed.title };
    }
    if (parsed.state === "closed") {
      return { kind: "closed", title: parsed.title };
    }
    return { kind: "open", title: parsed.title };
  } catch (err: unknown) {
    return {
      kind: "error",
      reason: `GitHub 响应数据校验失败：${formatUnknownError(err)}`,
    };
  }
}

export async function fetchGitHubIssueStatus(params: {
  readonly repo: RepoSlug;
  readonly token: string;
  readonly issueNumber: number;
  readonly fetchImpl?: FetchLike;
}): Promise<IssueLookupOutcome> {
  const fetchFn = params.fetchImpl ?? fetch;
  const url = `https://api.github.com/repos/${encodeURIComponent(params.repo.owner)}/${encodeURIComponent(params.repo.repo)}/issues/${String(params.issueNumber)}`;

  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${params.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "orca-board-stopgap-check",
      },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err: unknown) {
    return { kind: "error", reason: `网络请求失败：${formatUnknownError(err)}` };
  }

  let rawBody: string;
  try {
    rawBody = await response.text();
  } catch (err: unknown) {
    return { kind: "error", reason: `读取 GitHub 响应失败：${formatUnknownError(err)}` };
  }

  if (response.status === 404 || response.status === 410) {
    return { kind: "not_found" };
  }
  if (!response.ok) {
    const apiMessage = tryExtractGitHubErrorMessage(rawBody);
    const suffix = apiMessage !== null ? `（${apiMessage}）` : "";
    return { kind: "error", reason: `GitHub 接口返回 HTTP ${String(response.status)}${suffix}` };
  }
  return parseIssueResponseBody(rawBody, params.issueNumber);
}

export async function resolveGitHubCredentialsAndRepo(cwd: string): Promise<{
  readonly repo: RepoSlug;
  readonly token: string;
}> {
  const envRepo = process.env["GITHUB_REPOSITORY"]?.trim();
  let repo: RepoSlug;
  if (envRepo !== undefined && envRepo.length > 0) {
    repo = parseGitHubRepoSlug(envRepo);
  } else {
    const remoteOut = await runCommandBuffer("git", ["remote", "get-url", "origin"], cwd);
    const remoteText = new TextDecoder("utf-8", { fatal: true }).decode(remoteOut);
    repo = parseGitHubRepoSlug(remoteText);
  }

  const ghEnvToken = process.env["GITHUB_TOKEN"]?.trim();
  const fallbackEnvToken = process.env["GH_TOKEN"]?.trim();
  const envToken =
    ghEnvToken !== undefined && ghEnvToken.length > 0
      ? ghEnvToken
      : fallbackEnvToken;

  if (envToken !== undefined && envToken.length > 0) {
    return { repo, token: AuthTokenSchema.parse(envToken) };
  }

  try {
    const ghOut = await runCommandBuffer("gh", ["auth", "token"], cwd);
    const ghText = new TextDecoder("utf-8", { fatal: true }).decode(ghOut);
    return { repo, token: AuthTokenSchema.parse(ghText) };
  } catch (err: unknown) {
    throw new Error(
      `未设置 GITHUB_TOKEN / GH_TOKEN，且调用 gh auth token 获取登录凭证失败（${formatUnknownError(err)}）`,
      { cause: err },
    );
  }
}
