import { stripVTControlCharacters } from "node:util";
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
const VITEST_NO_TEST_FILES_LINE = /^No test files found, exiting with code 1$/u;

function hasVitestNoTestFilesLine(output: string): boolean {
  return stripVTControlCharacters(output)
    .split(/\r?\n/u)
    .some((line) => VITEST_NO_TEST_FILES_LINE.test(line));
}

const MessagesSchema = z.array(z.string());

/** replay-reporter.ts 写出的报告。 */
const ReplayReportSchema = z.object({
  moduleCount: z.number().int().nonnegative(),
  failedTests: z.array(z.object({ file: z.string(), testName: z.string(), messages: MessagesSchema })),
  hookFailures: z.array(z.object({ file: z.string(), scope: z.string(), messages: MessagesSchema })),
  unhandled: MessagesSchema,
});

export type ReplayReport = z.infer<typeof ReplayReportSchema>;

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

type BugRegressionReplayMode = "standard" | "old_fixtures";

export interface BugRegressionRunResult {
  readonly ok: boolean;
  readonly mergeBaseSha: string;
  readonly headSha: string;
  readonly testedFiles: readonly string[];
  /** 测试之外一起带到旧代码上的助手与夹具。 */
  readonly carriedFiles: readonly string[];
  /** 测试写到了、但按产品代码处理没带过去的改动文件。 */
  readonly leftBehindFiles: readonly string[];
  /** 回放方式：默认标准回放；全为测试代码改动且带新夹具全过时改跑旧夹具留旧版。 */
  readonly replayMode?: BugRegressionReplayMode;
  /** 「旧夹具留旧版」回放里保留在合并基准旧版的原有夹具。 */
  readonly keptOldFixtures?: readonly string[];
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

export function parseReplayReport(rawJson: string): ReplayReport {
  return parseJson(rawJson, ReplayReportSchema);
}

type HookFailure = ReplayReport["hookFailures"][number];

/**
 * 一处失败算不算数看它的第一条错误：后面的多半是它带出来的（读夹具失败，清理时接着报 undefined）。
 * 返回 null 表示算数。
 */
function uncountedOf(
  context: ReplayContext,
  messages: readonly string[],
): readonly UncountedFailure[] | null {
  const reasons = findUncountedReasons(context, messages[0] ?? "");
  return reasons.length === 0 ? null : reasons;
}

/** 所有失败都不算数时返回各条原因，有一条算数就返回 null。 */
function collectUncounted(context: ReplayContext, report: ReplayReport): readonly UncountedFailure[] | null {
  const uncounted: UncountedFailure[] = [];
  const spoiled: { readonly file: string; readonly name: string }[] = [];
  for (const test of report.failedTests) {
    const reasons = uncountedOf(context, test.messages);
    if (reasons === null) return null;
    uncounted.push(...reasons);
    spoiled.push({ file: test.file, name: test.testName });
  }
  const within = (hook: HookFailure, name: string): boolean => hook.scope === "" || name.startsWith(`${hook.scope} > `);
  // 从里往外看：里层缺东西以后，外层收尾钩子的报错是连带的。
  for (const hook of [...report.hookFailures].sort((a, b) => b.scope.length - a.scope.length)) {
    const cascaded = spoiled.some((item) => item.file === hook.file && within(hook, item.name));
    const reasons = uncountedOf(context, hook.messages);
    if (reasons === null && !cascaded) return null;
    uncounted.push(...(reasons ?? []));
    spoiled.push({ file: hook.file, name: hook.scope });
  }
  return uncounted;
}

function evaluateNonZeroReport(params: {
  readonly exitCode: number;
  readonly stderr: string;
  readonly report: ReplayReport | null;
  readonly context: ReplayContext;
}): BugRegressionEvaluation {
  const { report, context } = params;
  if (report === null) {
    return {
      ok: false,
      failureKind: "missing_report",
      reason: `旧代码上测试进程以退出码 ${String(params.exitCode)} 异常退出，且未产出 Vitest 报告（多为配置/运行环境崩溃而非受控测试失败）。已按安全默认拦截，请排查报错日志后重试。`,
      failedTests: [],
      suiteLoadFailures: [],
    };
  }
  const listed = report.failedTests.length + report.hookFailures.length;
  // 一条失败都没列时（只有未捕获的错误），看那些错误，再不行看进程的错误输出。
  const loose = report.unhandled.length > 0 ? report.unhandled : [params.stderr];
  const uncounted = collectUncounted(
    context,
    listed > 0 ? report : { ...report, failedTests: loose.map((text) => ({ file: "", testName: "", messages: [text] })) },
  );
  const details = {
    failedTests: report.failedTests,
    suiteLoadFailures: report.hookFailures.map((hook) => ({
      file: hook.scope === "" ? hook.file : `${hook.file} > ${hook.scope}`,
      message: hook.messages.join("\n").trim(),
    })),
  };
  if (uncounted !== null) {
    if (uncounted.some((item) => item.kind === "missing_fixture_export")) {
      return {
        ok: false,
        failureKind: "load_or_compile_failure",
        reason: `测试只因旧夹具缺导出而失败，不算复现——${describeUncounted(uncounted)}。请改成只测旧夹具已有导出的行为，或把新增导出拆到新夹具里。`,
        ...details,
      };
    }
    return {
      ok: false,
      failureKind: "not_reproduced",
      reason: `旧代码上的失败都不算复现，测试没跑到 bug 上——${describeUncounted(uncounted)}。测试要读的夹具放进 testing/ 或 fixtures/ 就会带过去；失败应来自本 bug 本身。`,
      ...details,
    };
  }
  if (report.failedTests.length > 0) {
    return {
      ok: true,
      failureKind: "assertion_failure",
      reason: `已在旧代码上复现失败：共 ${String(report.failedTests.length)} 条测试断言/运行失败（请验收核对下方失败原因是否对应本 bug）。`,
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
  readonly report: ReplayReport | null;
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
  const noTestsMatched =
    params.report === null
      ? hasVitestNoTestFilesLine(params.stdout) ||
        hasVitestNoTestFilesLine(params.stderr)
      : params.report.moduleCount === 0;
  if (noTestsMatched) {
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
  const replayMode = result.replayMode ?? "standard";
  const keptOldFixtures = result.keptOldFixtures ?? [];
  const lines: string[] = [
    `## 修 bug 旧代码失败验证（${result.ok ? "通过" : "未通过"}）`,
    `- 合并基准旧代码：\`${result.mergeBaseSha}\``,
    `- PR 最新提交：\`${result.headSha}\``,
    `- 回放方式：${replayMode === "old_fixtures" ? "旧夹具留旧版" : "标准回放"}`,
    `- 回放测试文件（${String(result.testedFiles.length)} 个）：${fileList}`,
    `- 一起带过去的助手与夹具（${String(result.carriedFiles.length)} 个）：${carriedList}`,
  ];
  if (keptOldFixtures.length > 0) {
    lines.push(
      `- 留旧版的原有夹具（${String(keptOldFixtures.length)} 个）：${keptOldFixtures.join("、")}`,
    );
  }
  lines.push(`- 判定结论：${result.evaluation.reason}`);
  if (result.leftBehindFiles.length > 0) {
    lines.push(
      `- ⚠ 测试写到了、但没带到旧代码上的改动文件（按产品代码处理；若其实是夹具，请验收判为没复现）：${result.leftBehindFiles.join("、")}`,
    );
  }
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
