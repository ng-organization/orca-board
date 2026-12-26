import { formatUnknownError } from "../../quality/check-shared.ts";
import { listWorkflowBotComments, postPullRequestComment } from "./github-actions-api.ts";
import type { GitHubApiClientOptions } from "./github-api.ts";
import { CHECK_NAMES, type RerunOutcome } from "./rerun-after-label-change.ts";

/** 留言里的一条：哪里没重跑成、怎么补。 */
export interface RerunFailureNotice {
  /** 写进留言的隐藏记号，同一遍检查的同一次运行只提醒一次。 */
  readonly marker: string;
  readonly text: string;
}

export function describeFailedRun(
  outcome: Extract<RerunOutcome, { kind: "failed" }>,
): RerunFailureNotice {
  const { run, reason } = outcome;
  const id = String(run.id);
  const command = `\`gh run rerun ${id}\``;
  const name = `**${CHECK_NAMES.get(run.path) ?? "检查"}**（run ${id}）`;
  const marker = `<!-- label-sync run=${id} attempt=${String(run.attempt)} -->`;
  if (outcome.stage === "never-ended") {
    return {
      marker,
      text: `${name}：为了重跑已经请求取消，但它一直没有结束（${reason}）。等它显示已取消以后，运行 ${command}。`,
    };
  }
  const before =
    run.conclusion === "cancelled"
      ? "这一遍已被取消，没能重新跑起来"
      : "这一遍的结果可能已过期，自动重跑没有成功";
  return { marker, text: `${name}：${before}（${reason}）。请运行 ${command}。` };
}

export function describeUnreadableRuns(headSha: string, reason: string): RerunFailureNotice {
  return {
    marker: `<!-- label-sync head=${headSha} -->`,
    text: `没能查到这个提交有哪些检查（${reason}），一遍都没有重跑。请运行 \`gh run list --commit ${headSha}\` 找到受影响的检查（ci；若改了工单标签还包括 pr-policy-guard）的编号，再对每个编号运行 \`gh run rerun <编号>\`。`,
  };
}

export function describeUnreadablePr(
  prNumber: number,
  reason: string,
  editedAt?: string,
): RerunFailureNotice {
  const pr = String(prNumber);
  const editedSuffix = editedAt === undefined ? "" : ` editedAt=${editedAt}`;
  return {
    marker: `<!-- label-sync pr=${pr} unreadable${editedSuffix} -->`,
    text: `没能读到 PR #${pr} 的当前内容（${reason}），没法判断要不要重跑 ci。请先运行 \`gh pr view ${pr} --json headRefOid\` 拿到提交号，再运行 \`gh run list --commit <提交号>\` 找到 ci 的编号并运行 \`gh run rerun <编号>\`。`,
  };
}

export interface CommentReport {
  readonly notes: readonly string[];
  readonly errors: readonly string[];
}

async function dropAlreadyPosted(
  client: GitHubApiClientOptions,
  prNumber: number,
  notices: readonly RerunFailureNotice[],
): Promise<{ readonly pending: readonly RerunFailureNotice[]; readonly notes: readonly string[] }> {
  try {
    const posted = await listWorkflowBotComments(client, prNumber);
    const pending = notices.filter(
      (notice) => !posted.some((body) => body.includes(notice.marker)),
    );
    return { pending, notes: [] };
  } catch (err: unknown) {
    // 查不到以前的留言时照样留：重复一条，好过 PR 上什么都看不到。
    return { pending: notices, notes: [`没能核对以前的留言，直接留言：${formatUnknownError(err)}`] };
  }
}

/** 一个 PR 上没重跑成的几遍合成一条留言。 */
export async function commentOnFailedReruns(params: {
  readonly client: GitHubApiClientOptions;
  readonly prNumber: number;
  readonly issueNumber: number;
  readonly labelName: string;
  readonly notices: readonly RerunFailureNotice[];
  readonly heading?: string;
}): Promise<CommentReport> {
  if (params.notices.length === 0) return { notes: [], errors: [] };
  const { pending, notes } = await dropAlreadyPosted(
    params.client,
    params.prNumber,
    params.notices,
  );
  if (pending.length === 0) return { notes, errors: [] };
  const heading =
    params.heading ??
    `工单 #${String(params.issueNumber)} 的 \`${params.labelName}\` 标签变了，这个 PR 的检查要按新标签重跑，但自动重跑没有成功，需要有人手动补一下：`;
  const body = [
    heading,
    "",
    ...pending.map((notice) => `- ${notice.text}`),
    "",
    ...pending.map((notice) => notice.marker),
  ].join("\n");
  const posted = await postPullRequestComment(params.client, params.prNumber, body);
  const errors = posted.ok
    ? []
    : [`在 PR #${String(params.prNumber)} 上留言也失败了：${posted.message}`];
  return { notes, errors };
}
