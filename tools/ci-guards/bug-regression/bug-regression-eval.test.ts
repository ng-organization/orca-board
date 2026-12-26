import { expect, it } from "vitest";
import {
  evaluateOldCodeTestRun,
  findChangedTestFiles,
  findChangedTestHelperFiles,
  formatBugRegressionReport,
  parseReplayReport,
  type ReplayReport,
} from "./bug-regression-eval.ts";
import {
  buildMissingExportStub,
  extractExportedNames,
  findFixtureCandidates,
  findKeptOldFixtures,
  isTestCode,
  isTestOnlyChange,
  selectFixtureFiles,
  stripTopLevelHooks,
} from "./replay-files.ts";
import { findUncountedReasons, formatMissingFixtureExportMessage, type ReplayContext } from "./replay-failures.ts";

const ROOT = "/tmp/old";
const CONTEXT: ReplayContext = {
  roots: [ROOT],
  isMissingRepoPath: (path) => ["packages/a/cases.json", "packages/a/new.ts", "packages/a/names.json"].includes(path),
  isNewProductModule: (path) => path === "packages/a/new.ts",
  newPackages: new Set(["@orca-board/fresh"]),
  isProductExport: (nameOrDir, subpath) =>
    (nameOrDir === "@orca-board/fresh" && subpath === ".") || (nameOrDir === "packages/a" && subpath === "./sub"),
};

const reportOf = (parts: Partial<ReplayReport>) =>
  parseReplayReport(JSON.stringify({ moduleCount: 1, failedTests: [], hookFailures: [], unhandled: [], ...parts }));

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

it("evaluateOldCodeTestRun 拦下缺测试、旧代码全过与未执行任何测试套件（Vitest 没找到测试文件）", () => {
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
  const assertionReport = reportOf({
    failedTests: [
      { file: "packages/contract/src/demo.test.ts", testName: "复现 #99：空字符串应返回错误", messages: ["AssertionError: expected true to be false"] },
    ],
  });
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
    leftBehindFiles: [],
    evaluation: assertionEval,
    rawStdout: "",
    rawStderr: "",
  });
  expect(md).toContain("复现 #99：空字符串应返回错误");
  expect(md).toContain("AssertionError: expected true to be false");
});

it("evaluateOldCodeTestRun 识别旧代码上的套件加载/导入失败并提醒验收重点核对", () => {
  const loadFailureReport = reportOf({
    hookFailures: [{ file: "packages/contract/src/new-export.test.ts", scope: "", messages: ["SyntaxError: missing export 'parseDevice'"] }],
  });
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
  const report = reportOf({});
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
  expect(selected.carried).toEqual(["packages/a/src/cases.json", "packages/a/src/screens/idle.txt", "packages/a/src/testing/raw.sql"]);
});

it("一处失败只看第一条错误，里层缺东西后的收尾报错也不算；别处有算数的照旧通过", () => {
  const gone = `Error: ENOENT: no such file or directory, open '${ROOT}/packages/a/cases.json'`;
  const later = "TypeError: Cannot read properties of undefined";
  const verdict = (parts: Partial<ReplayReport>) =>
    evaluateOldCodeTestRun({ testedFiles: ["a.test.ts"], exitCode: 1, stdout: "", stderr: "", report: reportOf(parts), context: CONTEXT }).ok;
  const test = (messages: string[]) => ({ file: "a", testName: "d > t", messages });
  const hook = (scope: string, messages: string[]) => ({ file: "a", scope, messages });

  expect(verdict({ failedTests: [test([gone, later])] })).toBe(false);
  expect(verdict({ hookFailures: [hook("d", [gone, later])] })).toBe(false);
  expect(verdict({ failedTests: [test([gone])], hookFailures: [hook("", [later])] })).toBe(false);
  expect(verdict({ hookFailures: [hook("d", [gone]), hook("", [later])] })).toBe(false);
  expect(verdict({ hookFailures: [hook("d", [""])] })).toBe(false);
  expect(verdict({ hookFailures: [hook("d", [`读配置失败\nCaused by: ${gone}`])] })).toBe(false);
  expect(verdict({ failedTests: [test([later, gone])] })).toBe(true);
  expect(verdict({ failedTests: [test([gone])], hookFailures: [hook("e", [later])] })).toBe(true);
});

it("夹具位置的文件只认完整路径；页面文件要在不含代码的目录里；没带的写进清单", () => {
  const candidates = ["a/b/fixtures/settings.json", "a/b/pages/card.html", "a/b/index.html", "a/b/table.toml"];
  const selected = selectFixtureFiles({
    candidates,
    manifests: [],
    codeDirs: new Set(["a", "a/b"]),
    sources: [
      { path: "a/b/cfg.ts", text: 'load("settings.json"); load("table.toml");' },
      { path: "a/b/x.test.ts", text: 'read("fixtures/settings.json", "pages/card.html", "index.html", "table.toml");' },
    ],
  });
  expect(selected).toEqual({
    carried: ["a/b/fixtures/settings.json", "a/b/pages/card.html"],
    leftBehind: ["a/b/index.html", "a/b/table.toml"],
  });
});

it("新开的包出口指向产品代码才算，早就有的仓内包没连上不算", () => {
  const from = `imported from ${ROOT}/packages/a/x.test.ts`;
  expect(reasons(`Cannot find package '@orca-board/charters' ${from}`)).toEqual(["missing_module:@orca-board/charters"]);
  expect(reasons(`"./helpers" is not exported under the conditions ["node"] from package ${ROOT}/packages/a`)).toEqual([
    "missing_module:packages/a 的 ./helpers",
  ]);
});

it("eslint.config.ts 认作测试代码的文件名，这里也认", () => {
  for (const name of ["test-fixture", "x-test-helper", "x-test-helpers", "test-helper", "x-test-utils", "test-utils", "x.e2e-helper"]) {
    expect(isTestCode(`packages/a/src/${name}.ts`), name).toBe(true);
  }
  expect(isTestCode("packages/a/src/latest-utils.ts")).toBe(false);
});

it("#1947 isTestOnlyChange 与 findKeptOldFixtures 正确区分纯测试改动与新旧代码夹具", () => {
  const testOnly = [
    { path: "packages/a/src/old-test-fixture.ts", status: "modified" as const },
    { path: "packages/a/src/new-test-fixture.ts", status: "added" as const },
    { path: "packages/a/src/cases.json", status: "modified" as const },
    { path: "packages/a/src/demo.test.ts", status: "modified" as const },
  ];
  expect(isTestOnlyChange(testOnly, ["packages/a/src/cases.json"])).toBe(true);
  expect(isTestOnlyChange([], [])).toBe(false);
  for (const extraPath of [
    "packages/a/src/product.ts",
    "package.json",
    "packages/a/tsconfig.json",
    ".github/workflows/ci.yml",
    "docs/guide.md",
  ]) {
    expect(
      isTestOnlyChange([...testOnly, { path: extraPath, status: "modified" as const }], ["packages/a/src/cases.json"]),
      extraPath,
    ).toBe(false);
  }
  expect(isTestOnlyChange(testOnly, [])).toBe(false);
  // 非代码数据夹具（如 cases.json）不留旧版，只保留修改过的代码夹具
  expect(
    findKeptOldFixtures(testOnly, [
      "packages/a/src/new-test-fixture.ts",
      "packages/a/src/old-test-fixture.ts",
      "packages/a/src/cases.json",
    ]),
  ).toEqual(["packages/a/src/old-test-fixture.ts"]);
});

it("#1947 extractExportedNames 跳过纯类型并收集 export * 说明符", () => {
  const exports = extractExportedNames({
    path: "a.ts",
    text: [
      "export type Foo = string;",
      "export interface Bar { x: number }",
      "export function listRunnable() {}",
      "export const { a, b } = { a: 1, b: 2 };",
      "export class Runner {}",
      "export enum Mode { A }",
      "export { helper as renamed, type Hidden };",
      "export default function main() {}",
    ].join("\n"),
  });
  expect(exports.hasStarExport).toBe(false);
  expect(exports.starSpecifiers).toEqual([]);
  expect([...exports.names].sort()).toEqual(["Mode", "Runner", "a", "b", "default", "listRunnable", "renamed"]);

  const star = extractExportedNames({ path: "b.ts", text: 'export * from "./c.ts";\nexport type * from "./t.ts";\n' });
  expect(star.hasStarExport).toBe(true);
  expect(star.starSpecifiers).toEqual(["./c.ts"]);
});

it("#1947 buildMissingExportStub 兼容默认导出、避免前缀碰撞且不写 TS 类型标注", () => {
  const stub = buildMissingExportStub({
    fixturePath: "packages/a/old-test-fixture.ts",
    oldText: "const __orcaMissingFixtureExport = 1;\nfunction extra() {}\n",
    missingNames: ["default", "extra", "a-b"],
  });
  expect(stub).toContain("__orcaMissingFixtureExport_1_");
  expect(stub).toContain("as default };");
  expect(stub).toContain("as extra };");
  expect(stub).toContain('as "a-b" };');
  expect(stub).not.toContain(": any");
  expect(stub).toContain(JSON.stringify(formatMissingFixtureExportMessage("packages/a/old-test-fixture.ts", "default")));
  expect(stub).toContain(JSON.stringify(formatMissingFixtureExportMessage("packages/a/old-test-fixture.ts", "extra")));
  expect(stub).toContain(JSON.stringify(formatMissingFixtureExportMessage("packages/a/old-test-fixture.ts", "a-b")));
  expect(buildMissingExportStub({ fixturePath: "a.ts", oldText: "", missingNames: [] })).toBe("");
});

it("#1947 旧夹具缺导出无论发生在加载、钩子还是用例里都判不通过；有真实断言失败仍算复现", () => {
  const ctx: ReplayContext = { ...CONTEXT, checkMissingOldFixtureExport: true };
  const stubMsg = `Error: ${formatMissingFixtureExportMessage("packages/a/wish-test-fixture.ts", "extraFilter")}`;
  const wrappedMsg = `Error: setup failed\nCaused by: Error: ${formatMissingFixtureExportMessage("packages/a/wish-test-fixture.ts", "EXTRA_CASES")}`;

  for (const report of [
    reportOf({ hookFailures: [{ file: "packages/a/wish.test.ts", scope: "", messages: [stubMsg] }] }),
    reportOf({ hookFailures: [{ file: "packages/a/wish.test.ts", scope: "演示分组", messages: [stubMsg] }] }),
    reportOf({ failedTests: [{ file: "packages/a/wish.test.ts", testName: "演示用例", messages: [stubMsg] }] }),
  ]) {
    const onlyMissing = evaluateOldCodeTestRun({
      testedFiles: ["packages/a/wish.test.ts"],
      exitCode: 1,
      stdout: "",
      stderr: "",
      report,
      context: ctx,
    });
    expect(onlyMissing.ok).toBe(false);
    expect(onlyMissing.failureKind).toBe("load_or_compile_failure");
    expect(onlyMissing.reason).toContain("packages/a/wish-test-fixture.ts");
    expect(onlyMissing.reason).toContain("extraFilter");
  }

  expect(findUncountedReasons(ctx, wrappedMsg)).toEqual([
    { kind: "missing_fixture_export", what: "packages/a/wish-test-fixture.ts 缺 EXTRA_CASES" },
  ]);
  // 标准回放模式（有产品代码改动的 PR）不启用缺导出标记判定
  expect(findUncountedReasons(CONTEXT, stubMsg)).toEqual([]);

  const onlyMissing = evaluateOldCodeTestRun({
    testedFiles: ["packages/a/wish.test.ts"],
    exitCode: 1,
    stdout: "",
    stderr: "",
    report: reportOf({ hookFailures: [{ file: "packages/a/wish.test.ts", scope: "", messages: [stubMsg] }] }),
    context: ctx,
  });

  // 同份报告里有真实断言失败仍算复现
  const withAssertion = evaluateOldCodeTestRun({
    testedFiles: ["packages/a/wish.test.ts"],
    exitCode: 1,
    stdout: "",
    stderr: "",
    report: reportOf({
      hookFailures: [{ file: "packages/a/wish.test.ts", scope: "", messages: [stubMsg] }],
      failedTests: [{ file: "packages/a/wish.test.ts", testName: "真实断言", messages: ["AssertionError: bad"] }],
    }),
    context: ctx,
  });
  expect(withAssertion.ok).toBe(true);
  expect(withAssertion.failureKind).toBe("assertion_failure");

  const oldFixtureMd = formatBugRegressionReport({
    ok: false,
    mergeBaseSha: "aaaa111",
    headSha: "bbbb222",
    testedFiles: ["packages/a/wish.test.ts"],
    carriedFiles: ["packages/a/new-test-fixture.ts"],
    leftBehindFiles: [],
    replayMode: "old_fixtures",
    keptOldFixtures: ["packages/a/wish-test-fixture.ts"],
    evaluation: onlyMissing,
    rawStdout: "",
    rawStderr: "",
  });
  expect(oldFixtureMd).toContain("回放方式：旧夹具留旧版");
  expect(oldFixtureMd).toContain("留旧版的原有夹具（1 个）：packages/a/wish-test-fixture.ts");
  expect(oldFixtureMd).not.toContain("一起带过去的助手与夹具（1 个）：packages/a/wish-test-fixture.ts");

  const stdAssertion = evaluateOldCodeTestRun({
    testedFiles: ["packages/a/wish.test.ts"],
    exitCode: 1,
    stdout: "",
    stderr: "",
    report: reportOf({
      failedTests: [{ file: "packages/a/wish.test.ts", testName: "真实断言", messages: ["AssertionError: bad"] }],
    }),
    context: CONTEXT,
  });
  const stdMd = formatBugRegressionReport({
    ok: true,
    mergeBaseSha: "aaaa111",
    headSha: "bbbb222",
    testedFiles: ["packages/a/wish.test.ts"],
    carriedFiles: [],
    leftBehindFiles: [],
    replayMode: "standard",
    keptOldFixtures: [],
    evaluation: stdAssertion,
    rawStdout: "",
    rawStderr: "",
  });
  expect(stdMd).toContain("回放方式：标准回放");
  expect(stdMd).not.toMatch(/留.{0,4}旧版|旧夹具/u);
});

it("#1947 截断的旧夹具缺导出报错仍认出夹具名并理顺提示文字", () => {
  const fixturePath = "packages/contract/src/demo-replay/door-test-fixture.ts";
  const otherPath = "packages/other/src/other-test-fixture.ts";
  const truncatedMsg =
    "AssertionError: expected [Function] to throw error including '没关' but got '旧夹具缺导出：packages/contract/src/demo-rep…'";
  const ctxWithKept: ReplayContext = {
    ...CONTEXT,
    checkMissingOldFixtureExport: true,
    keptOldFixtures: [fixturePath, otherPath],
  };

  const matchedEval = evaluateOldCodeTestRun({
    testedFiles: ["packages/contract/src/demo-replay/door-throw.test.ts"],
    exitCode: 1,
    stdout: "",
    stderr: "",
    report: reportOf({
      failedTests: [{ file: "door-throw.test.ts", testName: "开着门就报错", messages: [truncatedMsg] }],
    }),
    context: ctxWithKept,
  });
  expect(matchedEval.ok).toBe(false);
  expect(matchedEval.failureKind).toBe("load_or_compile_failure");
  expect(matchedEval.reason).toContain(fixturePath);
  expect(matchedEval.reason).not.toContain(otherPath);
  expect(matchedEval.reason).toContain("报错被截断");

  // 截断在导出名中间时仍匹配到夹具路径
  expect(
    findUncountedReasons(
      ctxWithKept,
      "Error: got '旧夹具缺导出：packages/contract/src/demo-replay/door-test-fixture.ts 缺 assertClo…'",
    ),
  ).toEqual([{ kind: "missing_fixture_export", what: `${fixturePath}（报错被截断，导出名未完整显示）` }]);

  // 连冒号也被截掉时，仍认出开头并列出留旧版夹具
  expect(findUncountedReasons(ctxWithKept, "Error: '旧夹具缺导出…'")).toEqual([
    { kind: "missing_fixture_export", what: `${fixturePath}、${otherPath}（报错被截断，导出名未完整显示）` },
  ]);

  // 标准回放不启用缺导出标记判定
  expect(findUncountedReasons(CONTEXT, truncatedMsg)).toEqual([]);

  // 没传 keptOldFixtures 时仍保留截断片段
  expect(
    findUncountedReasons({ ...CONTEXT, checkMissingOldFixtureExport: true }, truncatedMsg),
  ).toEqual([
    { kind: "missing_fixture_export", what: "packages/contract/src/demo-rep…（报错被截断，导出名未完整显示）" },
  ]);
});

it("#1947 stripTopLevelHooks 去掉顶层登记的 Vitest 钩子且保留注释、导出与普通语句", () => {
  const source = [
    'import { afterAll, afterEach as cleanup, beforeAll } from "vitest";',
    'import * as vitest from "vitest";',
    "// 保留这段注释",
    "export function leaveMark(): void {",
    '  process.env["DEMO_MARK"] = "脏";',
    "}",
    "beforeAll(() => { leaveMark(); });",
    "beforeEach(() => { leaveMark(); });",
    "cleanup(() => { process.env[\"DEMO_MARK\"] = \"\"; });",
    "vitest.afterEach(() => { process.env[\"DEMO_MARK\"] = \"\"; });",
    "(afterAll(() => {}));",
    "export function keepFn(): void {",
    "  afterEach(() => {});",
    "}",
    'export const CLEAN_MARK = "";',
    "",
  ].join("\n");

  const stripped = stripTopLevelHooks({ path: "mark-test-fixture.ts", text: source });
  expect(stripped).toContain("// 保留这段注释");
  expect(stripped).toContain("export function leaveMark(): void");
  expect(stripped).toContain('export const CLEAN_MARK = "";');
  expect(stripped).toContain("export function keepFn(): void {\n  afterEach(() => {});\n}");
  expect(stripped).not.toContain("beforeAll(() =>");
  expect(stripped).not.toContain("beforeEach(() =>");
  expect(stripped).not.toContain("cleanup(() =>");
  expect(stripped).not.toContain("vitest.afterEach(() =>");
  expect(stripped).not.toContain("(afterAll(() =>");
});

it("#1977 没报告时仅识别剥离颜色码后的完整 Vitest 未找到行，不拼凑跨流文本或误认近似行", () => {
  const phrase = ["No test", "files found"].join(" ");
  const exactLine = `${phrase}, exiting with code 1`;
  const run = (stdout: string, stderr = "") =>
    evaluateOldCodeTestRun({
      testedFiles: ["docs/stray.test.ts"],
      exitCode: 1,
      stdout,
      stderr,
      report: null,
      context: CONTEXT,
    });

  expect(run(`\r\n\u001b[31m${exactLine}\r\n\u001b[39m`).failureKind).toBe("not_executed");
  expect(run(`prefix ${exactLine}`).failureKind).toBe("missing_report");
  expect(run(`${exactLine} suffix`).failureKind).toBe("missing_report");
  expect(run(phrase).failureKind).toBe("missing_report");
  expect(run(`${phrase}, exiting with code 0`).failureKind).toBe("missing_report");
  expect(run(exactLine.toLowerCase()).failureKind).toBe("missing_report");
  expect(run(phrase, ", exiting with code 1").failureKind).toBe("missing_report");
});
