import { formatUnknownError, runCliIfMain } from "../../quality/check-shared.ts";
import {
  AuthTokenSchema,
  parseGitHubRepoSlug,
  resolveGitHubCredentialsAndRepo,
  type RepoSlug,
} from "../../quality/stopgap-github.ts";
import { parseFlagArgs, requirePositiveIntFlag } from "../pr-policy/cli-args.ts";
import {
  DEFAULT_API_BASE,
  DEFAULT_BRANCH,
  DEFAULT_GRACE_SECONDS,
  formatCleanupSummary,
  normalizeSha,
} from "./cleanup-policy.ts";
import { runMergeQueueCleanup } from "./github-client.ts";

export interface CleanupCliConfig {
  readonly repo: RepoSlug | null;
  readonly branch: string;
  readonly apiBase: string;
  readonly graphqlUrl: string;
  readonly currentRunId: number | null;
  readonly protectSha: string | null;
  readonly graceSeconds: number;
}

const KNOWN_FLAGS: ReadonlySet<string> = new Set([
  "repo",
  "branch",
  "api-base",
  "graphql-url",
  "current-run-id",
  "protect-sha",
  "grace-seconds",
]);

function parseNonNegativeIntFlag(
  values: ReadonlyMap<string, string>,
  name: string,
  fallback: number,
): number {
  const raw = values.get(name);
  if (raw === undefined) {
    return fallback;
  }
  if (!/^\d+$/u.test(raw)) {
    throw new Error(`参数 --${name} 必须是非负整数，当前为 "${raw}"`);
  }
  return Number(raw);
}

function resolveOptionalText(
  values: ReadonlyMap<string, string>,
  name: string,
): string | null {
  const raw = values.get(name)?.trim();
  return raw !== undefined && raw.length > 0 ? raw : null;
}

export function parseCleanupArgs(argv: readonly string[]): CleanupCliConfig {
  const { values } = parseFlagArgs(argv);
  for (const key of values.keys()) {
    if (!KNOWN_FLAGS.has(key)) {
      throw new Error(`未识别参数 --${key}`);
    }
  }
  const rawRepo = resolveOptionalText(values, "repo");
  const branch = resolveOptionalText(values, "branch") ?? DEFAULT_BRANCH;
  const apiBase = (resolveOptionalText(values, "api-base") ?? DEFAULT_API_BASE).replace(
    /\/+$/u,
    "",
  );
  const graphqlUrl =
    resolveOptionalText(values, "graphql-url") ?? `${apiBase}/graphql`;
  const currentRunId = values.has("current-run-id")
    ? requirePositiveIntFlag(values, "current-run-id")
    : null;
  const rawProtectSha = resolveOptionalText(values, "protect-sha");
  const protectSha = rawProtectSha !== null ? normalizeSha(rawProtectSha) : null;
  const graceSeconds = parseNonNegativeIntFlag(
    values,
    "grace-seconds",
    DEFAULT_GRACE_SECONDS,
  );
  return {
    repo: rawRepo !== null ? parseGitHubRepoSlug(rawRepo) : null,
    branch,
    apiBase,
    graphqlUrl,
    currentRunId,
    protectSha,
    graceSeconds,
  };
}

function readEnvToken(): string | null {
  const githubToken = process.env["GITHUB_TOKEN"]?.trim();
  if (githubToken !== undefined && githubToken.length > 0) {
    return AuthTokenSchema.parse(githubToken);
  }
  const ghToken = process.env["GH_TOKEN"]?.trim();
  if (ghToken !== undefined && ghToken.length > 0) {
    return AuthTokenSchema.parse(ghToken);
  }
  return null;
}

async function resolveRepoAndToken(
  explicitRepo: RepoSlug | null,
): Promise<{ readonly repo: RepoSlug; readonly token: string }> {
  const envToken = readEnvToken();
  if (explicitRepo !== null && envToken !== null) {
    return { repo: explicitRepo, token: envToken };
  }
  const fallback = await resolveGitHubCredentialsAndRepo(process.cwd());
  return {
    repo: explicitRepo ?? fallback.repo,
    token: envToken ?? fallback.token,
  };
}

async function runCli(): Promise<void> {
  const config = parseCleanupArgs(process.argv.slice(2));
  const creds = await resolveRepoAndToken(config.repo);
  const outcome = await runMergeQueueCleanup({
    client: {
      repo: creds.repo,
      token: creds.token,
      apiBase: config.apiBase,
      graphqlUrl: config.graphqlUrl,
    },
    branch: config.branch,
    currentRunId: config.currentRunId,
    protectSha: config.protectSha,
    graceSeconds: config.graceSeconds,
  });
  process.stdout.write(formatCleanupSummary(outcome));
  if (outcome.failedCancels.length > 0) {
    process.exitCode = 1;
  }
}

runCliIfMain(import.meta.url, "合并队列僵尸运行清理", () =>
  runCli().catch((err: unknown) => {
    process.stderr.write(
      `合并队列僵尸运行清理执行失败：${formatUnknownError(err)}\n`,
    );
    process.exitCode = 1;
  }),
);
