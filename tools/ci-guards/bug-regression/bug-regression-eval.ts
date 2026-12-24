import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { compareCodeUnitOrder } from "../../quality/check-shared.ts";
import type { ChangedFileEntry } from "../pr-policy/policy.ts";
import { isTestCode } from "./replay-files.ts";
import {
  describeUncounted,
  findUncountedReasons,
  type ReplayContext,
  type UncountedFailure,
} from "./replay-failures.ts";

const TEST_FILE_PATTERN = /\.test\.tsx?$/u;

const VitestAssertionResultSchema = z.object({
  fullName: z.string(),
  status: z.string(),
  failureMessages: z.array(z.string()).default([]),
});

const VitestSuiteResultSchema = z.object({
  name: z.string(),
  status: z.string(),
  message: z.string().default(""),
  assertionResults: z.array(VitestAssertionResultSchema).default([]),
});

const VitestJsonReportSchema = z.object({
  numTotalTestSuites: z.number().int().nonnegative(),
  numFailedTestSuites: z.number().int().nonnegative(),
  numTotalTests: z.number().int().nonnegative(),
  numFailedTests: z.number().int().nonnegative(),
  success: z.boolean(),
  testResults: z.array(VitestSuiteResultSchema).default([]),
});

export type VitestJsonReport = z.infer<typeof VitestJsonReportSchema>;

interface FailedTestDetail {
  readonly file: string;
  readonly testName: string;
  readonly messages: readonly string[];
}

interface SuiteLoadFailureDetail {
  readonly file: string;
  readonly message: string;
}

export interface BugRegressionEvaluation {
  readonly ok: boolean;
  readonly failureKind:
    | "none"
    | "missing_tests"
    | "passed_on_old_code"
    | "not_executed"
    | "missing_report"
    | "assertion_failure"
    | "not_reproduced"
    | "load_or_compile_failure";
  readonly reason: string;
  readonly failedTests: readonly FailedTestDetail[];
  readonly suiteLoadFailures: readonly SuiteLoadFailureDetail[];
}

export interface BugRegressionRunResult {
  readonly ok: boolean;
  readonly mergeBaseSha: string;
  readonly headSha: string;
  readonly testedFiles: readonly string[];
  /** 测试之外一起带到旧代码上的助手与夹具。 */
  readonly carriedFiles: readonly string[];
  readonly evaluation: BugRegressionEvaluation;
  readonly rawStdout: string;
  readonly rawStderr: string;
}

export function findChangedTestFiles(
  changedFiles: readonly ChangedFileEntry[],
): readonly string[] {
  return changedFiles
    .filter(
      (entry) =>
        entry.status !== "deleted" && TEST_FILE_PATTERN.test(entry.path),
    )
    .map((entry) => entry.path)
    .sort(compareCodeUnitOrder);
}

export function findChangedTestHelperFiles(
  changedFiles: readonly ChangedFileEntry[],
): readonly string[] {
  return changedFiles
    .filter(
      (entry) =>
        entry.status !== "deleted" && isTestCode(entry.path) && !TEST_FILE_PATTERN.test(entry.path),
    )
    .map((entry) => entry.path)
    .sort(compareCodeUnitOrder);
}

export function parseVitestJsonReport(rawJson: string): VitestJsonReport {
  return parseJson(rawJson, VitestJsonReportSchema);
}

function collectReportFailures(report: VitestJsonReport): {
  readonly failedTests: readonly FailedTestDetail[];
  readonly suiteLoadFailures: readonly SuiteLoadFailureDetail[];
} {
  const failedTests: FailedTestDetail[] = [];
  const suiteLoadFailures: SuiteLoadFailureDetail[] = [];

  for (const suite of report.testResults) {
    for (const assertion of suite.assertionResults) {
      if (assertion.status === "failed") {
        failedTests.push({
          file: suite.name,
          testName: assertion.fullName,
          messages: assertion.failureMessages,
        });
      }
    }
    if (
      suite.status === "failed" &&
      suite.assertionResults.every((a) => a.status !== "failed")
    ) {
      suiteLoadFailures.push({ file: suite.name, message: suite.message.trim() });
    }
  }
  return { failedTests, suiteLoadFailures };
}

/** 一条算复现的失败都没有时，返回各条不算的原因；有算数的返回 null。 */
function collectUncounted(
  context: ReplayContext,
  messageGroups: readonly (readonly string[])[],
): readonly UncountedFailure[] | null {
  const uncounted: UncountedFailure[] = [];
  for (const messages of messageGroups) {
    const reasons = messages.map((message) => findUncountedReasons(context, message));
    if (reasons.length === 0 || reasons.some((found) => found.length === 0)) return null;
    uncounted.push(...reasons.flat());
  }
  return uncounted;
}

function evaluateNonZeroReport(params: {
  readonly exitCode: number;
  readonly stderr: string;
  readonly report: VitestJsonReport | null;
  readonly context: ReplayContext;
}): BugRegressionEvaluation {
  if (params.report === null) {
    return {
      ok: false,
      failureKind: "missing_report",
      reason: `旧代码上测试进程以退出码 ${String(params.exitCode)} 异常退出，且未产出 Vitest JSON 报告（多为配置/运行环境崩溃而非受控测试失败）。已按安全默认拦截，请排查报错日志后重试。`,
      failedTests: [],
      suiteLoadFailures: [],
    };
  }
  const details = collectReportFailures(params.report);
  const groups = [
    ...details.failedTests.map((item) => item.messages),
    ...details.suiteLoadFailures.map((item) => [item.message]),
  ];
  // 报告里一条失败都没列（未捕获的错误）时，只能看进程的错误输出。
  const uncounted = collectUncounted(params.context, groups.length > 0 ? groups : [[params.stderr]]);
  if (uncounted !== null) {
    return {
      ok: false,
      failureKind: "not_reproduced",
      reason: `旧代码上的失败都不算复现，测试没跑到 bug 上——${describeUncounted(uncounted)}。测试要读的夹具得让程序认得出（放进 testing/ 或 fixtures/，或在测试代码里写出文件名、目录名）；失败应来自本 bug 本身。`,
      ...details,
    };
  }
  if (details.failedTests.length > 0) {
    return {
      ok: true,
      failureKind: "assertion_failure",
      reason: `已在旧代码上复现失败：共 ${String(details.failedTests.length)} 条测试断言/运行失败（请验收核对下方失败原因是否对应本 bug）。`,
      ...details,
    };
  }
  return {
    ok: true,
    failureKind: "load_or_compile_failure",
    reason:
      "旧代码上测试套件加载/导入失败（非纯断言失败，例如测试依赖了本 PR 新增导出或签名变更）；已记录完整报错供验收重点核对是否确实复现本 bug 根因。",
    ...details,
  };
}

/**
 * 评估「PR 新增/修改测试在 merge-base 旧代码上运行」的结果。
 */
export function evaluateOldCodeTestRun(params: {
  readonly testedFiles: readonly string[];
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly report: VitestJsonReport | null;
  readonly context: ReplayContext;
}): BugRegressionEvaluation {
  if (params.testedFiles.length === 0) {
    return {
      ok: false,
      failureKind: "missing_tests",
      reason:
        "关联工单带 bug 标签，但本 PR 未新增或修改任何测试文件（*.test.ts / *.test.tsx）。请先按 ADR 0012 与 AGENTS.md 编写能在旧代码上失败、在新代码上通过的回归测试。",
      failedTests: [],
      suiteLoadFailures: [],
    };
  }
  if (params.exitCode === 0) {
    return {
      ok: false,
      failureKind: "passed_on_old_code",
      reason: `PR 新增/修改的测试在合并基准的旧代码上全部通过，未能复现 bug（测试文件：${params.testedFiles.join("、")}）。请收紧测试断言使其准确命中 bug 根因并在旧代码上失败。`,
      failedTests: [],
      suiteLoadFailures: [],
    };
  }
  const noTestsMatched = /No test files found/iu.test(
    `${params.stdout}\n${params.stderr}`,
  );
  if (
    noTestsMatched ||
    (params.report !== null && params.report.numTotalTestSuites === 0)
  ) {
    return {
      ok: false,
      failureKind: "not_executed",
      reason: `Vitest 在旧代码上未实际执行任何测试套件（可能测试文件不在 vitest.config.ts 收录路径内：${params.testedFiles.join("、")}）。请将测试放到受管目录后重试。`,
      failedTests: [],
      suiteLoadFailures: [],
    };
  }
  return evaluateNonZeroReport(params);
}

function appendFailedTestLines(
  lines: string[],
  failedTests: readonly FailedTestDetail[],
): void {
  if (failedTests.length === 0) return;
  lines.push("", "### 旧代码上的失败用例明细（供验收核对）");
  for (const item of failedTests) {
    lines.push(`- **${item.testName}**（\`${item.file}\`）`);
    for (const msg of item.messages) {
      lines.push("```text", msg.trim().slice(0, 1200), "```");
    }
  }
}

function appendSuiteFailureLines(
  lines: string[],
  suiteLoadFailures: readonly SuiteLoadFailureDetail[],
): void {
  if (suiteLoadFailures.length === 0) return;
  lines.push("", "### 旧代码上的套件加载/导入失败明细（请验收重点核对）");
  for (const item of suiteLoadFailures) {
    lines.push(`- \`${item.file}\``);
    const preview = item.message.slice(0, 1200);
    if (preview.length > 0) {
      lines.push("```text", preview, "```");
    }
  }
}

export function formatBugRegressionReport(
  result: BugRegressionRunResult,
): string {
  const fileList =
    result.testedFiles.length > 0 ? result.testedFiles.join("、") : "（无）";
  const carriedList = result.carriedFiles.length > 0 ? result.carriedFiles.join("、") : "（无）";
  const lines: string[] = [
    `## 修 bug 旧代码失败验证（${result.ok ? "通过" : "未通过"}）`,
    `- 合并基准旧代码：\`${result.mergeBaseSha}\``,
    `- PR 最新提交：\`${result.headSha}\``,
    `- 回放测试文件（${String(result.testedFiles.length)} 个）：${fileList}`,
    `- 一起带过去的助手与夹具（${String(result.carriedFiles.length)} 个）：${carriedList}`,
    `- 判定结论：${result.evaluation.reason}`,
  ];
  appendFailedTestLines(lines, result.evaluation.failedTests);
  appendSuiteFailureLines(lines, result.evaluation.suiteLoadFailures);

  const hasStructured =
    result.evaluation.failedTests.length > 0 ||
    result.evaluation.suiteLoadFailures.length > 0;
  const combinedRaw = `${result.rawStdout}\n${result.rawStderr}`.trim();
  if (!hasStructured && combinedRaw.length > 0) {
    lines.push("", "### 旧代码测试原始输出摘录", "```text", combinedRaw.slice(0, 2000), "```");
  }
  return `${lines.join("\n")}\n`;
}
