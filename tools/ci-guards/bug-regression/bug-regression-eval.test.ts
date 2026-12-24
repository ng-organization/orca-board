import { expect, it } from "vitest";
import {
  evaluateOldCodeTestRun,
  findChangedTestFiles,
  findChangedTestHelperFiles,
  formatBugRegressionReport,
  parseVitestJsonReport,
} from "./bug-regression-eval.ts";
import { selectFixtureFiles, findFixtureCandidates } from "./replay-files.ts";
import { findUncountedReasons, type ReplayContext } from "./replay-failures.ts";

const ROOT = "/tmp/old";
const CONTEXT: ReplayContext = {
  roots: [ROOT],
  isMissingRepoPath: (path) => ["packages/a/cases.json", "packages/a/new.ts", "packages/a/names.json"].includes(path),
  isNewProductModule: (path) => path === "packages/a/new.ts",
  workspacePackages: new Set(["@orca-board/fresh"]),
};

it("findChangedTestFiles 只收集新增和修改的 *.test.{ts,tsx}，排除已删除测试与非测试文件", () => {
  expect(
    findChangedTestFiles([
      { path: "apps/server/src/handler.ts", status: "modified" },
      { path: "apps/server/src/handler.test.ts", status: "added" },
      { path: "apps/board/src/App.test.tsx", status: "modified" },
      { path: "apps/server/src/obsolete.test.ts", status: "deleted" },
    ]),
  ).toEqual(["apps/board/src/App.test.tsx", "apps/server/src/handler.test.ts"]);

  expect(
    findChangedTestHelperFiles([
      { path: "apps/server/src/handler.ts", status: "modified" },
      { path: "apps/server/src/db.integration-helper.ts", status: "added" },
      { path: "apps/board/src/ui.e2e-helper.tsx", status: "modified" },
      { path: "packages/contract/src/demo-test-fixture.ts", status: "added" },
      { path: "packages/contract/src/old-test-fixture.ts", status: "deleted" },
    ]),
  ).toEqual([
    "apps/board/src/ui.e2e-helper.tsx",
    "apps/server/src/db.integration-helper.ts",
    "packages/contract/src/demo-test-fixture.ts",
  ]);
});

it("evaluateOldCodeTestRun 拦下缺测试、旧代码全过与未执行任何测试套件（No test files found）", () => {
  const missing = evaluateOldCodeTestRun({
    testedFiles: [],
    exitCode: 0,
    stdout: "",
    stderr: "",
    report: null,
    context: CONTEXT,
  });
  expect(missing.ok).toBe(false);
  expect(missing.failureKind).toBe("missing_tests");

  const passedOnOld = evaluateOldCodeTestRun({
    testedFiles: ["apps/server/src/foo.test.ts"],
    exitCode: 0,
    stdout: "1 passed",
    stderr: "",
    report: null,
    context: CONTEXT,
  });
  expect(passedOnOld.ok).toBe(false);
  expect(passedOnOld.failureKind).toBe("passed_on_old_code");

  const noTestFiles = evaluateOldCodeTestRun({
    testedFiles: ["docs/stray.test.ts"],
    exitCode: 1,
    stdout: "No test files found, exiting with code 1",
    stderr: "",
    report: null,
    context: CONTEXT,
  });
  expect(noTestFiles.ok).toBe(false);
  expect(noTestFiles.failureKind).toBe("not_executed");
});

it("evaluateOldCodeTestRun 识别旧代码上的断言失败并生成验收明细报告", () => {
  const assertionReport = parseVitestJsonReport(
    JSON.stringify({
      numTotalTestSuites: 1,
      numFailedTestSuites: 1,
      numTotalTests: 1,
      numFailedTests: 1,
      success: false,
      testResults: [
        {
          name: "packages/contract/src/demo.test.ts",
          status: "failed",
          message: "",
          assertionResults: [
            {
              fullName: "复现 #99：空字符串应返回错误",
              status: "failed",
              failureMessages: ["AssertionError: expected true to be false"],
            },
          ],
        },
      ],
    }),
  );

  const assertionEval = evaluateOldCodeTestRun({
    testedFiles: ["packages/contract/src/demo.test.ts"],
    exitCode: 1,
    stdout: "",
    stderr: "",
    report: assertionReport,
    context: CONTEXT,
  });
  expect(assertionEval.ok).toBe(true);
  expect(assertionEval.failureKind).toBe("assertion_failure");

  const md = formatBugRegressionReport({
    ok: true,
    mergeBaseSha: "aaaa111",
    headSha: "bbbb222",
    testedFiles: ["packages/contract/src/demo.test.ts"],
    carriedFiles: ["packages/contract/src/demo.json"],
    evaluation: assertionEval,
    rawStdout: "",
    rawStderr: "",
  });
  expect(md).toContain("复现 #99：空字符串应返回错误");
  expect(md).toContain("AssertionError: expected true to be false");
});

it("evaluateOldCodeTestRun 识别旧代码上的套件加载/导入失败并提醒验收重点核对", () => {
  const loadFailureReport = parseVitestJsonReport(
    JSON.stringify({
      numTotalTestSuites: 1,
      numFailedTestSuites: 1,
      numTotalTests: 0,
      numFailedTests: 0,
      success: false,
      testResults: [
        {
          name: "packages/contract/src/new-export.test.ts",
          status: "failed",
          message: "SyntaxError: missing export 'parseDevice'",
          assertionResults: [],
        },
      ],
    }),
  );
  const loadEval = evaluateOldCodeTestRun({
    testedFiles: ["packages/contract/src/new-export.test.ts"],
    exitCode: 1,
    stdout: "",
    stderr: "",
    report: loadFailureReport,
    context: CONTEXT,
  });
  expect(loadEval.ok).toBe(true);
  expect(loadEval.failureKind).toBe("load_or_compile_failure");
  expect(loadEval.reason).toContain("供验收重点核对");
});

it("evaluateOldCodeTestRun 在未产出 Vitest JSON 报告（report === null）时必须判失败", () => {
  const missingReport = evaluateOldCodeTestRun({
    testedFiles: ["packages/contract/src/demo.test.ts"],
    exitCode: 1,
    stdout: "",
    stderr: "Failed to load vitest config",
    report: null,
    context: CONTEXT,
  });
  expect(missingReport.ok).toBe(false);
});

const reasons = (message: string): readonly string[] =>
  findUncountedReasons(CONTEXT, message).map((item) => `${item.kind}:${item.what}`);

it("缺仓库文件、装不上模块、语法错不算复现", () => {
  expect(reasons(`Error: ENOENT: no such file or directory, open '${ROOT}/packages/a/cases.json'`)).toEqual([
    "missing_file:packages/a/cases.json",
  ]);
  expect(reasons(`Cannot find module './names.json' imported from ${ROOT}/packages/a/x.test.ts`)).toEqual([
    "missing_module:./names.json",
  ]);
  expect(reasons(`Cannot find package 'left-pad' imported from ${ROOT}/packages/a/x.test.ts`)).toEqual([
    "missing_module:left-pad",
  ]);
  expect(reasons(`Failed to resolve import "./gone" from "packages/a/x.test.tsx". Does the file exist?`)).toEqual([
    "missing_module:./gone",
  ]);
  expect(reasons("Transform failed with 1 error:\n\n[PARSE_ERROR] Unexpected token\n [ packages/a/x.test.ts:2:3 ]")).toEqual([
    "syntax_error:packages/a/x.test.ts",
  ]);
  expect(reasons("expected value at line 1 column 16")).toEqual(["syntax_error:expected value at line 1 column 16"]);
});

it("新增的产品模块和新工作区包、临时目录缺文件、运行时解析错照旧算复现", () => {
  const from = `imported from ${ROOT}/packages/a/x.test.ts`;
  for (const message of [
    `Cannot find module './new.ts' ${from}`,
    `Cannot find module './new' ${from}`,
    `Cannot find module '/packages/a/new.ts' ${from}`,
    `Cannot find package '@orca-board/fresh' ${from}`,
    `Cannot find package 'left-pad' imported from /tmp/elsewhere/x.ts`,
    `"./sub" is not exported under the conditions ["node"] from package ${ROOT}/packages/a (see exports field)`,
    "Error: ENOENT: no such file or directory, open '/tmp/state/state.json'",
    "SyntaxError: Expected property name or '}' in JSON at position 1 (line 1 column 2)",
    "TypeError: describePort is not a function",
  ]) {
    expect(reasons(message), message).toEqual([]);
  }
});

it("报告没列出失败时按进程错误输出判；一条算数的都没有就变红", () => {
  const report = parseVitestJsonReport(
    JSON.stringify({ numTotalTestSuites: 1, numFailedTestSuites: 0, numTotalTests: 1, numFailedTests: 0, success: false }),
  );
  const run = (stderr: string) =>
    evaluateOldCodeTestRun({ testedFiles: ["a.test.ts"], exitCode: 1, stdout: "", stderr, report, context: CONTEXT });
  expect(run(`ENOENT: no such file or directory, open '${ROOT}/packages/a/cases.json'`).failureKind).toBe("not_reproduced");
  expect(run("Unhandled Rejection: boom").ok).toBe(true);
});

it("夹具按位置和谁在读来认，产品在读的和配置不带", () => {
  const candidates = findFixtureCandidates(
    [
      "packages/a/src/cases.json",
      "packages/a/src/screens/idle.txt",
      "packages/a/src/limits.json",
      "packages/a/src/banners/hello.txt",
      "packages/a/src/testing/raw.sql",
      "packages/a/src/install.sh",
      "tools/quality/knip.json",
      "packages/a/package.json",
      ".github/workflows/ci.yml",
      "docs/reference/openapi.json",
      "packages/a/src/new.ts",
    ].map((path) => ({ path, status: "added" as const })),
  );
  const selected = selectFixtureFiles({
    candidates,
    manifests: ['{"scripts":{"knip":"knip --config tools/quality/knip.json"}}'],
    codeDirs: new Set(["packages", "packages/a", "packages/a/src"]),
    sources: [
      {
        path: "packages/a/src/settings.ts",
        text: 'import limits from "./limits.json"; read(join(dir, "banners", `${name}.txt`)); walk("packages/a");',
      },
      {
        path: "packages/a/src/x.test.ts",
        text: 'read("cases.json"); read("limits.json"); read(`screens/${name}.txt`); run("install.sh"); read("knip.json");',
      },
    ],
  });
  expect(selected).toEqual(["packages/a/src/cases.json", "packages/a/src/screens/idle.txt", "packages/a/src/testing/raw.sql"]);
});
