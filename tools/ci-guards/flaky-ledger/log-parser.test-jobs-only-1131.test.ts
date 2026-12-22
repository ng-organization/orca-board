// #1131 验收测试：偶发失败台账只收测试类 job（test-unit / test-integration / test-e2e 及其分片）。
// static、pr-guard、bug-regression、check 等非测试 job（含前后空格、大小写变体、分片后缀，以及 lint / build / deploy
// 这类其它非测试 job）的日志里即便有真实的 ESLint 报错、类型报错或 Vitest FAIL 路径行，也一律不提取失败项；
// 测试类 job 照常提取测试文件与故障键。
import { describe, expect, it } from "vitest";
import { extractFailuresFromJobLog } from "./log-parser.ts";

const ESC = "\u001b";
const TS = "2026-12-20T08:00:00.0000000Z";
const withTimestamps = (lines: readonly string[]): string => lines.map((line) => `${TS} ${line}`).join("\n");

const ESLINT_LOG = withTimestamps([
  "> orca-board@0.0.0 lint /home/runner/work/orca-board/orca-board",
  "/home/runner/work/orca-board/orca-board/apps/server/src/adapters/sample.ts",
  "  12:7  error  'unused' is assigned a value but never used  @typescript-eslint/no-unused-vars",
  "✖ 1 problem (1 error, 0 warnings)",
  `${ESC}[31mError: ESLint failed with 1 error${ESC}[39m`,
  "##[error]Process completed with exit code 1.",
]);

const TYPE_ERROR_LOG = withTimestamps([
  "apps/server/src/adapters/sample.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.",
  "##[error]Type error: Type 'string' is not assignable to type 'number'.",
  "##[error]Process completed with exit code 1.",
]);

const FAILED_GUARD_TEST_PATH = "tools/layout/check-layout.test.ts";
const VITEST_FAIL_LOG = withTimestamps([
  `${ESC}[41m${ESC}[1m FAIL ${ESC}[22m${ESC}[49m [unit] ${FAILED_GUARD_TEST_PATH} > 布局检查 > 拒绝超长文件`,
  "AssertionError: expected 1 to be 0 // Object.is equality",
  "##[error]Process completed with exit code 1.",
]);

const MIXED_LOG = [ESLINT_LOG, TYPE_ERROR_LOG, VITEST_FAIL_LOG].join("\n");

const NON_TEST_LOGS = [
  { label: "Error: ESLint failed", log: ESLINT_LOG },
  { label: "##[error]Type error", log: TYPE_ERROR_LOG },
  { label: "Vitest FAIL 路径行", log: VITEST_FAIL_LOG },
  { label: "ESLint、类型报错与 FAIL 行混合", log: MIXED_LOG },
] as const;

const NON_TEST_JOB_NAMES: readonly string[] = [
  "static", "pr-guard", "bug-regression", "check",
  " static ", "STATIC", "Pr-Guard", " Bug-Regression ", " CHECK ",
  "static (1)", "pr-guard (2)", "bug-regression (3)",
  "lint", "build", "deploy",
];

describe("#1131 验收：非测试 job 的报错不提取任何失败项", () => {
  for (const jobName of NON_TEST_JOB_NAMES) {
    it.each(NON_TEST_LOGS)(`job ${JSON.stringify(jobName)} 的日志含 $label 时返回空列表`, ({ log }) => {
      expect(extractFailuresFromJobLog(jobName, log)).toEqual([]);
    });
  }
});

const TEST_JOB_CASES = [
  ["test-unit", "test-unit"],
  ["test-integration", "test-integration"],
  ["test-e2e", "test-e2e"],
  ["test-e2e (1)", "test-e2e"],
  ["test-e2e (6)", "test-e2e"],
  ["test-unit (2)", "test-unit"],
] as const;

const FLAKY_TEST_PATH = "apps/server/src/adapters/flaky-sample.integration.test.ts";

describe("#1131 验收：测试类 job 照常提取失败项", () => {
  it.each(TEST_JOB_CASES)("job %j 的日志有 Vitest FAIL 行时提取测试文件", (jobName) => {
    const log = withTimestamps([
      `${ESC}[41m FAIL ${ESC}[49m [integration] ${FLAKY_TEST_PATH} > 偶发套件 > 偶发用例`,
      "AssertionError: expected true to be false // Object.is equality",
      "##[error]Process completed with exit code 1.",
    ]);
    expect(extractFailuresFromJobLog(jobName, log)).toEqual([
      { kind: "test-file", key: FLAKY_TEST_PATH, displayName: "flaky-sample.integration.test.ts" },
    ]);
  });

  it.each(TEST_JOB_CASES)("job %j 的日志没有 FAIL 行时按 job 组名 %s 提取故障键", (jobName, group) => {
    const log = withTimestamps([
      `${ESC}[31mError: apiResponse.json: Response has been disposed${ESC}[39m`,
      "##[error]Process completed with exit code 1.",
    ]);
    const key = `${group}: apiResponse.json: Response has been disposed`;
    expect(extractFailuresFromJobLog(jobName, log)).toEqual([{ kind: "fault", key, displayName: key }]);
  });

  it("测试类 job 的日志同时含 ESLint、类型报错与 FAIL 行时，照常只按 FAIL 行提取测试文件", () => {
    expect(extractFailuresFromJobLog("test-unit", MIXED_LOG)).toEqual([
      { kind: "test-file", key: FAILED_GUARD_TEST_PATH, displayName: "check-layout.test.ts" },
    ]);
  });
});
