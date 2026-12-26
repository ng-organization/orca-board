import { appendFile } from "node:fs/promises";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { formatUnknownError, runCliIfMain } from "./quality/check-shared.ts";
import {
  collectLocalPackageJsonDiffs,
  collectLocalPnpmWorkspaceDiff,
  ensureGitCommitAvailable,
  listGitDiffChangedFiles,
  resolveMergeBase,
  syncBaseProtectedConfigs,
} from "./ci-guards/pr-policy/base-config-sync.ts";
import { resolveEffectiveBaseRef } from "./ci-guards/pr-policy/effective-base.ts";
import { parseFlagArgs, requirePositiveIntFlag } from "./ci-guards/pr-policy/cli-args.ts";
import {
  evaluateMergeGroupViaApi,
  evaluatePullRequestViaApi,
} from "./ci-guards/pr-policy/merge-group-guard.ts";
import {
  fetchIssueDetails,
  fetchPullRequestDetails,
  type GitHubApiClientOptions,
} from "./ci-guards/github/github-api.ts";
import {
  evaluatePrPolicy,
  extractClosingIssueNumbers,
  type LinkedIssueRecord,
  type PrPolicyEvaluation,
} from "./ci-guards/pr-policy/policy.ts";
import {
  parseGitHubRepoSlug,
  resolveGitHubCredentialsAndRepo,
} from "./quality/stopgap-github.ts";

const OfflineIssuesSchema = z.array(
  z.object({
    number: z.number().int().positive(),
    state: z.enum(["open", "closed"]).default("open"),
    title: z.string().default("offline-issue"),
    labels: z.array(z.string()),
  }),
);

async function writeGitHubOutputs(
  outputs: Readonly<Record<string, string>>,
): Promise<void> {
  const outputPath = process.env["GITHUB_OUTPUT"]?.trim();
  if (outputPath === undefined || outputPath.length === 0) {
    return;
  }
  const lines = Object.entries(outputs).map(([k, v]) => `${k}=${v}`);
  await appendFile(outputPath, `${lines.join("\n")}\n`, "utf8");
}

function printEvaluationReport(
  evaluation: PrPolicyEvaluation,
  contextLabel: string,
): void {
  const issuesText =
    evaluation.linkedIssueNumbers.length > 0
      ? evaluation.linkedIssueNumbers.map((n) => `#${String(n)}`).join("、")
      : "（无）";
  if (!evaluation.ok) {
    const lines = evaluation.violations.map((v, i) => {
      const prefix = v.path !== undefined ? `[${v.path}] ` : "";
      return `${String(i + 1)}. ${prefix}${v.message}`;
    });
    process.stderr.write(
      `${contextLabel}未通过（关联工单：${issuesText}，共 ${String(evaluation.violations.length)} 处问题）：\n${lines.join("\n")}\n`,
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write(
    `${contextLabel}通过：mode=${evaluation.mode}，is_bug=${String(evaluation.isBug)}，关联工单=${issuesText}\n`,
  );
}

function resolveLinkedIssuesOffline(
  issueNumbers: readonly number[],
  offlineJson: string,
): readonly LinkedIssueRecord[] {
  const records = parseJson(offlineJson, OfflineIssuesSchema);
  const byNum = new Map(records.map((item) => [item.number, item]));
  return issueNumbers.map((num): LinkedIssueRecord => {
    const found = byNum.get(num);
    if (found === undefined) {
      return { kind: "not_found", number: num };
    }
    return {
      kind: "issue",
      number: found.number,
      state: found.state,
      title: found.title,
      labels: found.labels,
    };
  });
}

async function resolveLocalEvalContext(
  cwd: string,
  values: ReadonlyMap<string, string>,
): Promise<{
  readonly baseRef: string;
  readonly headRef: string;
  readonly prMerged: boolean;
  readonly linkedIssues: readonly LinkedIssueRecord[];
}> {
  const offlineBody = values.get("pr-body");
  const offlineIssuesJson = values.get("issue-labels-json");
  if (offlineBody !== undefined && offlineIssuesJson !== undefined) {
    const repo = parseGitHubRepoSlug(
      values.get("repo") ?? "ng-organization/orca-board",
    );
    const nums = extractClosingIssueNumbers(offlineBody, repo);
    return {
      baseRef: values.get("base") ?? "main",
      headRef: values.get("head") ?? "HEAD",
      prMerged: false,
      linkedIssues: resolveLinkedIssuesOffline(nums, offlineIssuesJson),
    };
  }

  const prNumber = requirePositiveIntFlag(values, "pr-number");
  const creds = await resolveGitHubCredentialsAndRepo(cwd);
  const client: GitHubApiClientOptions = { repo: creds.repo, token: creds.token };
  const pr = await fetchPullRequestDetails(client, prNumber);
  const baseRef = values.get("base") ?? pr.baseSha;
  const headRef = values.get("head") ?? pr.headSha;
  await ensureGitCommitAvailable(cwd, baseRef);
  await ensureGitCommitAvailable(cwd, headRef);
  const nums = extractClosingIssueNumbers(pr.body, creds.repo);
  const linkedIssues = await Promise.all(
    nums.map((num) => fetchIssueDetails(client, num)),
  );
  return { baseRef, headRef, prMerged: pr.merged, linkedIssues };
}

async function runEvaluateLocal(
  values: ReadonlyMap<string, string>,
): Promise<void> {
  const cwd = values.get("cwd") ?? process.cwd();
  const ctx = await resolveLocalEvalContext(cwd, values);
  const effectiveBaseRef = await resolveEffectiveBaseRef({
    cwd,
    recordedBaseRef: ctx.baseRef,
    prHeadRef: ctx.headRef,
  });
  const mergeBaseSha = await resolveMergeBase(cwd, effectiveBaseRef, ctx.headRef);
  const changedFiles = await listGitDiffChangedFiles(cwd, mergeBaseSha, ctx.headRef);
  const [packageJsonDiffs, pnpmWorkspaceDiff] = await Promise.all([
    collectLocalPackageJsonDiffs({
      cwd,
      mergeBaseSha,
      headSha: ctx.headRef,
      changedFiles,
    }),
    collectLocalPnpmWorkspaceDiff({
      cwd,
      mergeBaseSha,
      headSha: ctx.headRef,
      changedFiles,
    }),
  ]);
  const evaluation = evaluatePrPolicy({
    linkedIssues: ctx.linkedIssues,
    changedFiles,
    packageJsonDiffs,
    pnpmWorkspaceDiff,
    prMerged: ctx.prMerged,
  });

  await writeGitHubOutputs({
    mode: evaluation.mode,
    is_bug: String(evaluation.isBug),
    base_sha: effectiveBaseRef,
    merge_base_sha: mergeBaseSha,
    head_sha: ctx.headRef,
    linked_issues: evaluation.linkedIssueNumbers.join(","),
  });
  printEvaluationReport(evaluation, "PR 策略与防改松检查");
}

async function runEvaluateApi(
  values: ReadonlyMap<string, string>,
): Promise<void> {
  const cwd = values.get("cwd") ?? process.cwd();
  const prNumber = requirePositiveIntFlag(values, "pr-number");
  const creds = await resolveGitHubCredentialsAndRepo(cwd);
  const client: GitHubApiClientOptions = { repo: creds.repo, token: creds.token };

  const { baseSha, evaluation } = await evaluatePullRequestViaApi(client, prNumber);
  await writeGitHubOutputs({
    mode: evaluation.mode,
    is_bug: String(evaluation.isBug),
    base_sha: baseSha,
    linked_issues: evaluation.linkedIssueNumbers.join(","),
  });
  printEvaluationReport(evaluation, "主干信任根 PR 防改松守卫");
}

function describeBugRegressionFailure(reason: string): string {
  switch (reason) {
    case "bug_regression_missing_ci_run":
      return "合并队列信任根守卫未通过：未找到头提交最新的 ci.yml 运行记录（bug-regression 回归检查未执行）。请重跑或触发 ci.yml。";
    case "bug_regression_not_success":
      return "合并队列信任根守卫未通过：头提交最新一遍 ci.yml 的 bug-regression 回归检查未通过或尚未完成。请重跑最新一遍 ci.yml（bug-regression）。";
    case "bug_regression_check_unavailable":
      return "合并队列信任根守卫未通过：无法查询头提交最新一遍 ci.yml 的 bug-regression 回归检查状态。请稍后重跑 ci.yml。";
    default:
      return `合并队列信任根守卫未通过：bug-regression 回归检查校验未通过（${reason}）。请重跑最新一遍 ci.yml。`;
  }
}

async function runEvaluateMergeGroup(
  values: ReadonlyMap<string, string>,
): Promise<void> {
  const cwd = values.get("cwd") ?? process.cwd();
  const headRef = values.get("head-ref") ?? process.env["MERGE_GROUP_HEAD_REF"] ?? "";
  const baseRef = values.get("base-ref") ?? process.env["MERGE_GROUP_BASE_REF"] ?? "";
  if (baseRef.trim().length === 0) {
    throw new Error(
      "evaluate-merge-group 必须提供 --base-ref 或 MERGE_GROUP_BASE_REF（已按 fail-closed 拒绝放行）。",
    );
  }
  const creds = await resolveGitHubCredentialsAndRepo(cwd);
  const client: GitHubApiClientOptions = { repo: creds.repo, token: creds.token };

  const groupResult = await evaluateMergeGroupViaApi({
    client,
    headRef,
    baseRef,
  });
  for (const item of groupResult.results) {
    printEvaluationReport(
      item.evaluation,
      `合并队列信任根 PR 防改松守卫（PR #${String(item.prNumber)}）`,
    );
  }
  if (!groupResult.ok) {
    if (groupResult.bugRegressionReason !== undefined) {
      process.stderr.write(
        `${describeBugRegressionFailure(groupResult.bugRegressionReason)}\n`,
      );
    }
    process.exitCode = 1;
    return;
  }
  process.stdout.write(
    `合并队列信任根校验通过：分支 ${groupResult.branch} 已启用 ALLGREEN，PR ${groupResult.prNumbers.map((n) => `#${String(n)}`).join("、")} 符合策略。\n`,
  );
}

async function runSyncBaseConfig(
  values: ReadonlyMap<string, string>,
): Promise<void> {
  const cwd = values.get("cwd") ?? process.cwd();
  const baseSha = values.get("base");
  if (baseSha === undefined || baseSha.trim().length === 0) {
    throw new Error("sync-base-config 必须提供 --base <commit-sha>");
  }
  await ensureGitCommitAvailable(cwd, baseSha);
  const result = await syncBaseProtectedConfigs({ cwd, baseSha });
  process.stdout.write(
    `主干检查配置同步完成（基准 ${baseSha}）：还原受保护整文件 ${String(result.restoredProtectedFiles.length)} 个，清理多余受保护文件 ${String(result.removedExtraProtectedFiles.length)} 个，同步子包 package.json ${String(result.syncedPackageJsonScripts.length)} 个，合并 pnpm-workspace.yaml=${String(result.syncedPnpmWorkspace)}。\n`,
  );
}

async function runCli(): Promise<void> {
  const argv = process.argv.slice(2);
  const subcommand = argv[0] ?? "";
  const { values } = parseFlagArgs(argv.slice(1));
  switch (subcommand) {
    case "evaluate-local":
      await runEvaluateLocal(values);
      return;
    case "evaluate-api":
      await runEvaluateApi(values);
      return;
    case "evaluate-merge-group":
      await runEvaluateMergeGroup(values);
      return;
    case "sync-base-config":
      await runSyncBaseConfig(values);
      return;
    default:
      throw new Error(
        `用法：node tools/check-pr-guard.ts <evaluate-local|evaluate-api|evaluate-merge-group|sync-base-config> ...（收到 "${subcommand}"）`,
      );
  }
}

runCliIfMain(import.meta.url, "PR 防改松守卫", () =>
  runCli().catch((err: unknown) => {
    process.stderr.write(`PR 防改松守卫执行失败：${formatUnknownError(err)}\n`);
    process.exitCode = 1;
  }),
);
