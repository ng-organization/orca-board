// #1977 验收测试（单测）：有报告时只看报告里的套件数，不搜输出；没报告时只认 Vitest 自己打的那一行。
import { expect, it } from "vitest";
import {
  evaluateOldCodeTestRun,
  parseReplayReport,
  type ReplayReport,
} from "./bug-regression-eval.ts";
import type { ReplayContext } from "./replay-failures.ts";

const NOT_FOUND_PHRASE = ["No test", "files found"].join(" ");
const NOT_FOUND_LINE = `${NOT_FOUND_PHRASE}, exiting with code 1`;
const NOT_EXECUTED_REASON = "未实际执行任何测试套件（可能测试文件不在 vitest.config.ts 收录路径内";
const RETRY_HINT = "请将测试放到受管目录后重试";
const TESTED_FILE = "packages/contract/src/demo.test.ts";

/** 默认标准回放上下文（有产品代码改动的 PR 走的判法）。 */
const STANDARD_CONTEXT: ReplayContext = {
  roots: ["/tmp/old"],
  isMissingRepoPath: () => false,
  isNewProductModule: () => false,
  newPackages: new Set(),
  isProductExport: () => false,
};

const reportOf = (parts: Partial<ReplayReport>): ReplayReport =>
  parseReplayReport(
    JSON.stringify({ moduleCount: 1, failedTests: [], hookFailures: [], unhandled: [], ...parts }),
  );

const evaluate = (params: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly report: ReplayReport | null;
  readonly exitCode?: number;
  readonly testedFiles?: readonly string[];
}) =>
  evaluateOldCodeTestRun({
    testedFiles: params.testedFiles ?? [TESTED_FILE],
    exitCode: params.exitCode ?? 1,
    stdout: params.stdout ?? "",
    stderr: params.stderr ?? "",
    report: params.report,
    context: STANDARD_CONTEXT,
  });

it.each([
  {
    title: "用例名里带目标字样",
    stdout: `× ${TESTED_FILE} > 演示：${NOT_FOUND_PHRASE}\n`,
    stderr: "",
    testName: `演示：${NOT_FOUND_PHRASE}`,
    messages: ["AssertionError: expected 0 to be 1"],
  },
  {
    title: "断言报错里带目标字样",
    stdout: `AssertionError: expected '${NOT_FOUND_PHRASE}' to be 'ok'\n`,
    stderr: "",
    testName: "演示：断言报错",
    messages: [`AssertionError: expected '${NOT_FOUND_PHRASE}' to be 'ok'`],
  },
  {
    title: "标准输出日志里带目标字样",
    stdout: `stdout | ${TESTED_FILE} > 演示：日志\n业务日志提到 ${NOT_FOUND_PHRASE} 仅供参考\n`,
    stderr: "",
    testName: "演示：日志",
    messages: ["AssertionError: expected 0 to be 1"],
  },
  {
    title: "错误输出日志里带目标字样",
    stdout: "",
    stderr: `stderr | ${TESTED_FILE} > 演示：错误日志\n业务告警提到 ${NOT_FOUND_PHRASE}\n`,
    testName: "演示：错误日志",
    messages: ["AssertionError: expected 0 to be 1"],
  },
  {
    title: "标准输出里整行打印了 Vitest 原文",
    stdout: `\n${NOT_FOUND_LINE}\n`,
    stderr: "",
    testName: "演示：整行日志",
    messages: ["AssertionError: expected 0 to be 1"],
  },
])("#1977 有报告且有失败用例时，不搜输出直接判复现：$title", ({ stdout, stderr, testName, messages }) => {
  const result = evaluate({
    stdout,
    stderr,
    report: reportOf({
      moduleCount: 1,
      failedTests: [{ file: TESTED_FILE, testName, messages }],
    }),
  });
  expect(result.ok).toBe(true);
  expect(result.failureKind).toBe("assertion_failure");
});

it("#1977 有报告且套件加载失败时，输出里带目标字样仍判复现", () => {
  const result = evaluate({
    stdout: `SyntaxError: missing export 'describePort' (${NOT_FOUND_PHRASE})\n`,
    report: reportOf({
      moduleCount: 1,
      hookFailures: [
        {
          file: TESTED_FILE,
          scope: "",
          messages: [`SyntaxError: missing export 'describePort' (${NOT_FOUND_PHRASE})`],
        },
      ],
    }),
  });
  expect(result.ok).toBe(true);
  expect(result.failureKind).toBe("load_or_compile_failure");
});

it.each([
  {
    title: "断言报错文本夹着目标字样",
    stdout: `AssertionError: expected '${NOT_FOUND_PHRASE}' to equal 'ok'\n`,
    stderr: "",
  },
  {
    title: "错误日志前后有别的字",
    stdout: "",
    stderr: `Crash log: prefix ${NOT_FOUND_PHRASE} suffix\n`,
  },
  {
    title: "用例标题行里夹着目标字样",
    stdout: ` × ${TESTED_FILE} > title with ${NOT_FOUND_PHRASE}\n`,
    stderr: "",
  },
])("#1977 没报告且目标字样只是夹在别的字里时，不当成没跑到测试：$title", ({ stdout, stderr }) => {
  const result = evaluate({ stdout, stderr, report: null });
  expect(result.ok).toBe(false);
  expect(result.failureKind).toBe("missing_report");
});

it.each([
  {
    title: "无颜色输出里的 Vitest 原文行",
    stdout: `\n RUN  v5.1.1 /repo\n\n${NOT_FOUND_LINE}\n\nfilter: docs/stray.test.ts\n`,
    stderr: "",
  },
  {
    title: "带颜色码输出里的 Vitest 原文行",
    stdout: `\n\u001b[1m RUN \u001b[22m v5.1.1 /repo\n\n\u001b[31m${NOT_FOUND_LINE}\n\u001b[39m\nfilter: docs/stray.test.ts\n`,
    stderr: "",
  },
  {
    title: "错误输出里的 Vitest 原文行",
    stdout: "",
    stderr: `\n${NOT_FOUND_LINE}\n`,
  },
])("#1977 守门：没报告且出现 Vitest 自己打的那一行时，照旧判未执行且报错不变：$title", ({ stdout, stderr }) => {
  const result = evaluate({
    testedFiles: ["docs/stray.test.ts"],
    stdout,
    stderr,
    report: null,
  });
  expect(result.ok).toBe(false);
  expect(result.failureKind).toBe("not_executed");
  expect(result.reason).toContain(NOT_EXECUTED_REASON);
  expect(result.reason).toContain("docs/stray.test.ts");
  expect(result.reason).toContain(RETRY_HINT);
});

it.each([
  { title: "输出为空", stdout: "" },
  { title: "输出带目标行", stdout: `\n${NOT_FOUND_LINE}\n` },
])("#1977 守门：有报告但套件数是 0 时，照旧判未执行且报错不变：$title", ({ stdout }) => {
  const result = evaluate({
    testedFiles: ["docs/stray.test.ts"],
    stdout,
    report: reportOf({ moduleCount: 0 }),
  });
  expect(result.ok).toBe(false);
  expect(result.failureKind).toBe("not_executed");
  expect(result.reason).toContain(NOT_EXECUTED_REASON);
  expect(result.reason).toContain("docs/stray.test.ts");
  expect(result.reason).toContain(RETRY_HINT);
});

it("#1977 守门：标准回放下旧代码全绿仍拦，没报告且配置崩溃仍判 missing_report", () => {
  const passed = evaluate({ exitCode: 0, stdout: "1 passed", report: null });
  expect(passed.ok).toBe(false);
  expect(passed.failureKind).toBe("passed_on_old_code");

  const crashed = evaluate({ stderr: "Failed to load vitest config", report: null });
  expect(crashed.ok).toBe(false);
  expect(crashed.failureKind).toBe("missing_report");
});
