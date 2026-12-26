import { formatUnknownError } from "../../quality/check-shared.ts";
import type { GitHubApiClientOptions } from "./github-api.ts";
import {
  describeFailedRun,
  describeUnreadableRuns,
  type RerunFailureNotice,
} from "./label-sync-comment.ts";
import {
  handleLatestRun,
  listLatestCheckRuns,
  type HandledRun,
  type WaitPlan,
} from "./rerun-after-label-change.ts";

export type CheckRoundResult =
  | { readonly kind: "handled"; readonly headSha: string; readonly runs: readonly HandledRun[] }
  | { readonly kind: "unreadable"; readonly headSha: string; readonly reason: string };

/** 在指定提交上跑一轮检查核对与按需重跑；传 workflowPath 时只处理该工作流。 */
export async function runCheckRound(params: {
  readonly client: GitHubApiClientOptions;
  readonly prNumber: number;
  readonly headSha: string;
  readonly changedAtMs: number;
  readonly plan: WaitPlan;
  readonly earlier: readonly HandledRun[];
  readonly workflowPath?: string;
}): Promise<CheckRoundResult> {
  const context = {
    client: params.client,
    prNumber: params.prNumber,
    labelChangedAtMs: params.changedAtMs,
    plan: params.plan,
  };
  try {
    const listed = await listLatestCheckRuns(params.client, params.headSha);
    const targetRuns =
      params.workflowPath === undefined
        ? listed
        : listed.filter((run) => run.path === params.workflowPath);
    const runs = await Promise.all(
      targetRuns.map(async (run) => ({
        run,
        outcome: await handleLatestRun(context, run, params.earlier),
      })),
    );
    return { kind: "handled", headSha: params.headSha, runs };
  } catch (err: unknown) {
    return { kind: "unreadable", headSha: params.headSha, reason: formatUnknownError(err) };
  }
}

/** 汇总一轮检查处理结果中的跳过提示、错误与失败留言条目。 */
export function collectRunOutcomes(params: {
  readonly prNumber: number;
  readonly last: CheckRoundResult;
  readonly unreadableLabel: string;
  readonly missingRunsMessage: string;
}): {
  readonly skippedMessages: readonly string[];
  readonly errors: readonly string[];
  readonly notices: readonly RerunFailureNotice[];
} {
  const skippedMessages: string[] = [];
  const errors: string[] = [];
  const notices: RerunFailureNotice[] = [];
  const prLabel = `PR #${String(params.prNumber)}`;
  if (params.last.kind === "unreadable") {
    errors.push(`${prLabel} ${params.unreadableLabel}：${params.last.reason}`);
    notices.push(describeUnreadableRuns(params.last.headSha, params.last.reason));
  } else if (params.last.runs.length === 0) {
    skippedMessages.push(params.missingRunsMessage);
  }
  for (const { run, outcome } of params.last.kind === "handled" ? params.last.runs : []) {
    const label = `${prLabel} 的 ${run.path}（run ${String(run.id)}）`;
    if (outcome.kind === "untouched") {
      skippedMessages.push(`${label}${outcome.note}。`);
    } else if (outcome.kind === "failed") {
      errors.push(`重跑 ${label}失败：${outcome.reason}`);
      notices.push(describeFailedRun(outcome));
    }
  }
  return { skippedMessages, errors, notices };
}

/** 统一输出重跑同步 CLI 的摘要、跳过说明与错误信息，并在失败时设置非零退出码。 */
export function printSyncOutcome(params: {
  readonly summary: string;
  readonly skippedMessages: readonly string[];
  readonly errors: readonly string[];
  readonly ok: boolean;
}): void {
  process.stdout.write(`${params.summary}\n`);
  for (const msg of params.skippedMessages) {
    process.stdout.write(`- ${msg}\n`);
  }
  if (!params.ok) {
    for (const err of params.errors) {
      process.stderr.write(`错误：${err}\n`);
    }
    process.exitCode = 1;
  }
}
