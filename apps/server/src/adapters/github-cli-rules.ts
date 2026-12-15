import { parseJson, type GithubUnavailableReason } from "@orca-board/contract";
import { z } from "zod";

export const DEFAULT_GITHUB_CLI_TIMEOUT_MS = 15_000;
export const MAX_GITHUB_CLI_TIMEOUT_MS = 2_147_483_647;

const GITHUB_HOST = "github.com";
const REPO_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/u;
const ENCODED_TRAVERSAL_PATTERN = /%(?:2e|2f|5c|00|25)/iu;

const STRIPPED_ENV_KEYS: ReadonlySet<string> = new Set([
  "GH_REPO",
  "GH_HOST",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
]);

const ALLOWED_READ_JSON_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "issue list",
  "issue view",
  "pr list",
  "pr view",
  "run list",
  "run view",
  "workflow list",
]);

const NOT_LOGGED_IN_PATTERNS: readonly RegExp[] = [
  /\bgh auth login\b/iu,
  /\bHTTP 401\b/iu,
  /\bBad credentials\b/iu,
  /\bRequires authentication\b/iu,
  /\bauthentication required\b/iu,
  /\bnot logged into any GitHub hosts\b/iu,
];

const RATE_LIMIT_PATTERNS: readonly RegExp[] = [
  /\brate limit\b/iu,
  /\bsecondary rate limit\b/iu,
  /\babuse detection\b/iu,
];

const NO_ACCESS_PATTERNS: readonly RegExp[] = [
  /\bHTTP 403\b/iu,
  /\bHTTP 404\b/iu,
  /Could not resolve to a Repository\b/iu,
  /\bRepository not found\b/iu,
  /\bResource not accessible\b/iu,
  /\bneeds the "[^"]+" scope\b/iu,
];

const RESOURCE_NOT_FOUND_PATTERNS: readonly RegExp[] = [
  /Could not resolve to an? (?:issue or pull request|Issue|PullRequest)\b/iu,
];

export interface GithubRepoTarget {
  readonly owner: string;
  readonly repo: string;
  readonly slug: string;
}

export type GithubReadResult =
  | { readonly ok: true; readonly data: unknown }
  | {
      readonly ok: false;
      readonly reason: GithubUnavailableReason;
      readonly notFound?: true;
    };

function isValidRepoSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.startsWith("-") &&
    REPO_SEGMENT_PATTERN.test(segment)
  );
}

export function parseGithubRemote(remote: string): GithubRepoTarget | null {
  const trimmed = remote.trim();
  const parts = trimmed.split("/");
  if (parts.length !== 3) return null;
  const [host, rawOwner, rawRepo] = parts;
  if (host === undefined || rawOwner === undefined || rawRepo === undefined) return null;
  if (host.toLowerCase() !== GITHUB_HOST) return null;
  if (!isValidRepoSegment(rawOwner) || !isValidRepoSegment(rawRepo)) return null;
  const owner = rawOwner.toLowerCase();
  const repo = rawRepo.toLowerCase();
  return { owner, repo, slug: `${owner}/${repo}` };
}

function isRepoOverrideFlag(arg: string): boolean {
  return (
    arg === "--repo" ||
    arg === "-R" ||
    arg.startsWith("--repo=") ||
    (arg.startsWith("-R") && arg.length > 2)
  );
}

export function buildReadJsonArgv(
  args: readonly string[],
  slug: string,
): readonly string[] | null {
  const cmd = args[0];
  const sub = args[1];
  if (cmd === undefined || sub === undefined) return null;
  if (!ALLOWED_READ_JSON_SUBCOMMANDS.has(`${cmd} ${sub}`)) return null;
  const sepIndex = args.indexOf("--");
  const flagSlice = sepIndex === -1 ? args.slice(2) : args.slice(2, sepIndex);
  if (flagSlice.some(isRepoOverrideFlag)) return null;
  if (sepIndex === -1) return [...args, "--repo", slug];
  return [...args.slice(0, sepIndex), "--repo", slug, ...args.slice(sepIndex)];
}

function hasControlOrWhitespace(text: string): boolean {
  if (/\s/u.test(text)) return true;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hasUnsafeApiPathChars(resolved: string): boolean {
  return (
    resolved.length === 0 ||
    resolved.startsWith("-") ||
    resolved.includes("://") ||
    resolved.includes("//") ||
    resolved.includes("\\") ||
    resolved.includes("#") ||
    hasControlOrWhitespace(resolved)
  );
}

function isSafeRepoApiPathPart(pathPart: string, expectedPrefix: string): boolean {
  if (pathPart !== expectedPrefix && !pathPart.startsWith(`${expectedPrefix}/`)) {
    return false;
  }
  if (ENCODED_TRAVERSAL_PATTERN.test(pathPart) || pathPart.includes("{") || pathPart.includes("}")) {
    return false;
  }
  const segments = pathPart.split("/");
  return segments.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

export function buildReadApiArgv(
  path: string,
  target: GithubRepoTarget,
): readonly string[] | null {
  const resolved = path
    .replaceAll("{owner}", target.owner)
    .replaceAll("{repo}", target.repo)
    .replaceAll("{org}", target.owner);
  if (hasUnsafeApiPathChars(resolved)) return null;
  const queryIdx = resolved.indexOf("?");
  const pathPart = queryIdx === -1 ? resolved : resolved.slice(0, queryIdx);
  const repoPrefix = `repos/${target.owner}/${target.repo}`;
  const orgPrefix = `orgs/${target.owner}`;
  if (
    !isSafeRepoApiPathPart(pathPart, repoPrefix) &&
    !isSafeRepoApiPathPart(pathPart, orgPrefix)
  ) {
    return null;
  }
  return ["api", "--method", "GET", resolved];
}

export function isGhResourceNotFound(stderrText: string): boolean {
  return RESOURCE_NOT_FOUND_PATTERNS.some((pattern) => pattern.test(stderrText));
}

export function classifyGhFailure(
  exitCode: number | null,
  stderrText: string,
): GithubUnavailableReason {
  if (exitCode === 4) return "not_logged_in";
  if (NOT_LOGGED_IN_PATTERNS.some((pattern) => pattern.test(stderrText))) {
    return "not_logged_in";
  }
  if (RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(stderrText))) {
    return "failed";
  }
  if (NO_ACCESS_PATTERNS.some((pattern) => pattern.test(stderrText))) {
    return "no_access";
  }
  return "failed";
}

export function parseGhJsonOutput(stdoutText: string): GithubReadResult {
  try {
    return { ok: true, data: parseJson(stdoutText, z.unknown()) };
  } catch (err: unknown) {
    if (err instanceof SyntaxError || err instanceof z.ZodError) {
      return { ok: false, reason: "failed" };
    }
    throw err;
  }
}

export function buildGhEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!STRIPPED_ENV_KEYS.has(key) && value !== undefined) env[key] = value;
  }
  return {
    ...env,
    GH_HOST: GITHUB_HOST,
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
    GH_SPINNER_DISABLED: "1",
    NO_COLOR: "1",
    CLICOLOR: "0",
    LC_ALL: "C",
  };
}

export function resolveGithubCliTimeoutMs(timeoutMs?: number): number {
  if (timeoutMs === undefined) return DEFAULT_GITHUB_CLI_TIMEOUT_MS;
  if (
    typeof timeoutMs !== "number" ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > MAX_GITHUB_CLI_TIMEOUT_MS
  ) {
    throw new RangeError(
      `githubCliTimeoutMs must be a finite number in (0, ${String(MAX_GITHUB_CLI_TIMEOUT_MS)}], got ${String(timeoutMs)}`,
    );
  }
  return Math.max(1, Math.trunc(timeoutMs));
}
