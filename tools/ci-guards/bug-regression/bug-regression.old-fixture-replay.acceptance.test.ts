// #1947 验收守门单测：保证「只改测试代码时旧夹具留旧版」不破坏现有分类与产品代码 PR 判法。
import { expect, it } from "vitest";
import {
  evaluateOldCodeTestRun,
  findChangedTestFiles,
  findChangedTestHelperFiles,
  formatBugRegressionReport,
  parseReplayReport,
  type ReplayReport,
} from "./bug-regression-eval.ts";
import { findUncountedReasons, type ReplayContext } from "./replay-failures.ts";
import { isTestCode } from "./replay-files.ts";

const ROOT = "/tmp/old";
const CONTEXT: ReplayContext = {
  roots: [ROOT],
  isMissingRepoPath: () => false,
  isNewProductModule: () => false,
  newPackages: new Set(),
  isProductExport: () => false,
};

const reportOf = (parts: Partial<ReplayReport>) =>
  parseReplayReport(JSON.stringify({ moduleCount: 1, failedTests: [], hookFailures: [], unhandled: [], ...parts }));

it("#1947 守门：纯测试夹具与测试文件分类不受改动影响，产品源码不被当成测试代码", () => {
  const entries = [
    { path: "packages/outbound-args/src/testing/help-tables-test-fixture.ts", status: "modified" as const },
    { path: "packages/outbound-args/src/testing/help-tables-wish.integration.test.ts", status: "modified" as const },
    { path: "packages/outbound-args/src/testing/extra-cases-test-fixture.ts", status: "added" as const },
  ];
  expect(entries.every((entry) => isTestCode(entry.path))).toBe(true);
  expect(isTestCode("packages/contract/src/port.ts")).toBe(false);
  expect(findChangedTestFiles(entries)).toEqual([
    "packages/outbound-args/src/testing/help-tables-wish.integration.test.ts",
  ]);
  expect(findChangedTestHelperFiles(entries)).toEqual([
    "packages/outbound-args/src/testing/extra-cases-test-fixture.ts",
    "packages/outbound-args/src/testing/help-tables-test-fixture.ts",
  ]);
});

it("#1947 守门：默认（含产品代码改动）判法下，产品缺导出加载失败仍算复现、旧代码全过仍拦", () => {
  const missingProductExport = reportOf({
    hookFailures: [
      {
        file: "packages/contract/src/port.test.ts",
        scope: "",
        messages: ["TypeError: (0 , __vite_ssr_import_1__.describePort) is not a function"],
      },
    ],
  });
  expect(findUncountedReasons(CONTEXT, "TypeError: (0 , __vite_ssr_import_1__.describePort) is not a function")).toEqual([]);
  expect(findUncountedReasons(CONTEXT, "SyntaxError: missing export 'describePort'")).toEqual([]);

  const loadEval = evaluateOldCodeTestRun({
    testedFiles: ["packages/contract/src/port.test.ts"],
    exitCode: 1,
    stdout: "",
    stderr: "",
    report: missingProductExport,
    context: CONTEXT,
  });
  expect(loadEval.ok).toBe(true);
  expect(loadEval.failureKind).toBe("load_or_compile_failure");

  const passedEval = evaluateOldCodeTestRun({
    testedFiles: ["packages/contract/src/port.test.ts"],
    exitCode: 0,
    stdout: "1 passed",
    stderr: "",
    report: null,
    context: CONTEXT,
  });
  expect(passedEval.ok).toBe(false);
  expect(passedEval.failureKind).toBe("passed_on_old_code");
});

it("#1947 守门：报告保留现有回放测试文件与带过去夹具字段", () => {
  const assertionEval = evaluateOldCodeTestRun({
    testedFiles: ["packages/contract/src/wish.test.ts"],
    exitCode: 1,
    stdout: "",
    stderr: "",
    report: reportOf({
      failedTests: [{ file: "packages/contract/src/wish.test.ts", testName: "t", messages: ["AssertionError: bad"] }],
    }),
    context: CONTEXT,
  });
  const md = formatBugRegressionReport({
    ok: true,
    mergeBaseSha: "aaaa111",
    headSha: "bbbb222",
    testedFiles: ["packages/contract/src/wish.test.ts"],
    carriedFiles: [],
    leftBehindFiles: [],
    evaluation: assertionEval,
    rawStdout: "",
    rawStderr: "",
  });
  expect(md).toContain("回放测试文件");
  expect(md).toContain("一起带过去的助手与夹具");
  expect(md).toContain("判定结论");
});
