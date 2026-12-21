import { z } from "zod";

export const IN_FLIGHT_STATUSES = [
  "queued",
  "in_progress",
  "waiting",
  "pending",
] as const;

export const DEFAULT_BRANCH = "main";
export const DEFAULT_API_BASE = "https://api.github.com";
export const DEFAULT_GRACE_SECONDS = 30;
export const REST_PER_PAGE = 100;
export const GRAPHQL_PAGE_SIZE = 100;
export const MAX_REST_PAGES = 20;
export const MAX_GRAPHQL_PAGES = 20;

export const MergeQueueResponseSchema = z.object({
  data: z
    .object({
      repository: z
        .object({
          mergeQueue: z
            .object({
              entries: z.object({
                pageInfo: z.object({
                  hasNextPage: z.boolean(),
                  endCursor: z.string().nullable(),
                }),
                nodes: z.array(
                  z
                    .object({
                      headCommit: z.object({ oid: z.string().min(1) }).nullable(),
                    })
                    .nullable(),
                ),
              }),
            })
            .nullable(),
        })
        .nullable(),
    })
    .nullable(),
  errors: z.array(z.unknown()).optional(),
});

export const MergeGroupRunItemSchema = z.object({
  id: z.number().int().positive(),
  event: z.string(),
  status: z.string().nullable(),
  head_branch: z.string().nullable().optional(),
  head_sha: z.string().min(1),
  created_at: z.string().min(1),
});

export const MergeGroupRunsPageSchema = z.object({
  workflow_runs: z.array(MergeGroupRunItemSchema),
});

export interface InFlightRun {
  readonly id: number;
  readonly event: string;
  readonly status: string;
  readonly headBranch: string | null;
  readonly headSha: string;
  readonly createdAt: string;
}

type ProtectionReason =
  | "current_run_id"
  | "protect_sha"
  | "grace_period"
  | "invalid_created_at";

interface SkippedRun {
  readonly run: InFlightRun;
  readonly reason: ProtectionReason;
}

export interface RunClassification {
  readonly activeRuns: readonly InFlightRun[];
  readonly skippedRuns: readonly SkippedRun[];
  readonly staleRuns: readonly InFlightRun[];
}

export interface ClassificationOptions {
  readonly activeShas: ReadonlySet<string>;
  readonly currentRunId: number | null;
  readonly protectSha: string | null;
  readonly graceSeconds: number;
  readonly nowMs: number;
}

export interface CancelFailure {
  readonly runId: number;
  readonly status: number;
  readonly message: string;
}

export interface CleanupOutcome {
  readonly branch: string;
  readonly activeShaCount: number;
  readonly scannedInFlightCount: number;
  readonly skippedProtectedCount: number;
  readonly cancelledRunIds: readonly number[];
  readonly alreadyCompletedRunIds: readonly number[];
  readonly failedCancels: readonly CancelFailure[];
}

export function normalizeSha(sha: string): string {
  return sha.trim().toLowerCase();
}

export function toInFlightRun(
  item: z.infer<typeof MergeGroupRunItemSchema>,
): InFlightRun {
  return {
    id: item.id,
    event: item.event,
    status: item.status ?? "",
    headBranch: item.head_branch ?? null,
    headSha: normalizeSha(item.head_sha),
    createdAt: item.created_at,
  };
}

export function matchesTargetBranch(
  headBranch: string | null,
  targetBranch: string,
): boolean {
  if (headBranch === null || headBranch.length === 0) {
    return false;
  }
  return headBranch.startsWith(`gh-readonly-queue/${targetBranch}/`);
}

export function parseLinkNextUrl(linkHeader: string | null): string | null {
  if (linkHeader === null || linkHeader.trim().length === 0) {
    return null;
  }
  for (const part of linkHeader.split(",")) {
    const match = /^\s*<([^>]+)>\s*;\s*rel\s*=\s*(?:"next"|next(?:\s|$|;))/iu.exec(part);
    if (match?.[1] !== undefined && match[1].length > 0) {
      return match[1];
    }
  }
  return null;
}

export function resolveSameOriginNextUrl(
  linkHeader: string | null,
  apiBase: string,
): string | null {
  const rawNext = parseLinkNextUrl(linkHeader);
  if (rawNext === null) {
    return null;
  }
  const baseOrigin = new URL(apiBase).origin;
  const nextUrl = new URL(rawNext, apiBase);
  if (nextUrl.origin !== baseOrigin) {
    throw new Error(
      `REST 分页 Link 头指向异源地址（${nextUrl.origin}），已按安全策略拒绝携带令牌请求。`,
    );
  }
  return nextUrl.toString();
}

function findProtectionReason(
  run: InFlightRun,
  options: ClassificationOptions,
): ProtectionReason | null {
  if (options.currentRunId !== null && run.id === options.currentRunId) {
    return "current_run_id";
  }
  if (
    options.protectSha !== null &&
    normalizeSha(run.headSha) === normalizeSha(options.protectSha)
  ) {
    return "protect_sha";
  }
  if (options.graceSeconds > 0) {
    const createdMs = Date.parse(run.createdAt);
    if (Number.isNaN(createdMs)) {
      return "invalid_created_at";
    }
    if (options.nowMs - createdMs < options.graceSeconds * 1000) {
      return "grace_period";
    }
  }
  return null;
}

export function classifyInFlightRuns(
  runs: readonly InFlightRun[],
  options: ClassificationOptions,
): RunClassification {
  const activeRuns: InFlightRun[] = [];
  const skippedRuns: SkippedRun[] = [];
  const staleRuns: InFlightRun[] = [];

  for (const run of runs) {
    if (options.activeShas.has(normalizeSha(run.headSha))) {
      activeRuns.push(run);
      continue;
    }
    const reason = findProtectionReason(run, options);
    if (reason !== null) {
      skippedRuns.push({ run, reason });
      continue;
    }
    staleRuns.push(run);
  }

  return { activeRuns, skippedRuns, staleRuns };
}

export function parseMergeQueuePageShas(parsed: z.infer<typeof MergeQueueResponseSchema>): {
  readonly shas: readonly string[];
  readonly hasNextPage: boolean;
  readonly endCursor: string | null;
} {
  if (parsed.errors !== undefined && parsed.errors.length > 0) {
    throw new Error(`GraphQL 查询返回 errors（共 ${String(parsed.errors.length)} 条），按 fail-safe 终止清理。`);
  }
  const repository = parsed.data?.repository;
  if (repository === undefined || repository === null) {
    throw new Error("GraphQL 响应缺少 repository 对象，按 fail-safe 终止清理。");
  }
  const mergeQueue = repository.mergeQueue;
  if (mergeQueue === null) {
    throw new Error("目标分支未找到 mergeQueue 对象，按 fail-safe 终止清理。");
  }
  const shas: string[] = [];
  for (const node of mergeQueue.entries.nodes) {
    if (node?.headCommit !== null && node?.headCommit !== undefined) {
      shas.push(normalizeSha(node.headCommit.oid));
    }
  }
  return {
    shas,
    hasNextPage: mergeQueue.entries.pageInfo.hasNextPage,
    endCursor: mergeQueue.entries.pageInfo.endCursor,
  };
}

export function formatCleanupSummary(outcome: CleanupOutcome): string {
  const allCancelled = [
    ...outcome.cancelledRunIds,
    ...outcome.alreadyCompletedRunIds,
  ];
  const idList = allCancelled.length > 0 ? allCancelled.join(", ") : "无";
  const lines = [
    `合并队列僵尸运行清理摘要（分支 ${outcome.branch}）：`,
    `- 活跃 SHA 数：${String(outcome.activeShaCount)}`,
    `- 扫描到的在途运行数：${String(outcome.scannedInFlightCount)}`,
    `- 跳过保护的运行数：${String(outcome.skippedProtectedCount)}`,
    `- 已取消运行（${String(allCancelled.length)} 个，其中 409 已完成 ${String(outcome.alreadyCompletedRunIds.length)} 个）：${idList}`,
  ];
  if (outcome.failedCancels.length > 0) {
    lines.push(`- 取消失败（${String(outcome.failedCancels.length)} 个）：`);
    for (const failure of outcome.failedCancels) {
      lines.push(`  - run ${String(failure.runId)}：${failure.message}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
