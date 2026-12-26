// #1947 验收打回：失败只因旧夹具没有某个导出的，不管写在哪、报什么错，都不算复现。只看检查命令的退出码和输出。
import { afterAll, beforeAll, expect, it } from "vitest";
import { createDemoRepo, demoTest, type DemoBranch, type DemoRepo } from "./replay-demo.e2e-helper.ts";

const OLD_FIXTURE = "export function keepNames(names: readonly string[]): readonly string[] {\n  return names;\n}\n";
const NEW_FUNCTION = "export function extraNames(names: readonly string[]): readonly string[] {\n  return names;\n}\n";
const NEW_CONST = 'export const EXTRA_CASES = ["a", "b"];\n';
const NEW_CLASS = "export class ExtraBase {}\n";
const RE_EXPORT = 'export * from "./names-test-fixture.ts";\n';

const FROM_FIXTURE = 'from "./names-test-fixture.ts";';
const FROM_BARREL = 'from "./barrel-test-fixture.ts";';
const CALL_EXTRA = 'const names = extraNames(["a"]);';
const EXPECT_NAMES = 'expect(names).toEqual(["a"]);';

const BASE_FILES = { "names-test-fixture.ts": OLD_FIXTURE, "barrel-test-fixture.ts": RE_EXPORT };

interface MissingExportCase {
  readonly title: string;
  readonly exportName: string;
  readonly branch: DemoBranch;
}

const MISSING_EXPORT_CASES: readonly MissingExportCase[] = [
  {
    title: "整份加载时拿新常量铺用例",
    exportName: "EXTRA_CASES",
    branch: {
      name: "fix/missing-const-each",
      files: {
        "names-test-fixture.ts": `${OLD_FIXTURE}${NEW_CONST}`,
        "const-each.test.ts": [
          'import { expect, it } from "vitest";',
          `import { EXTRA_CASES } ${FROM_FIXTURE}`,
          'it.each(EXTRA_CASES)("演示 %s", (name) => { expect(name).toHaveLength(1); });',
          "",
        ].join("\n"),
      },
    },
  },
  {
    title: "整份加载时继承新类",
    exportName: "ExtraBase",
    branch: {
      name: "fix/missing-class",
      files: {
        "names-test-fixture.ts": `${OLD_FIXTURE}${NEW_CLASS}`,
        "class.test.ts": demoTest({
          imports: [`import { ExtraBase } ${FROM_FIXTURE}`],
          setup: ["class Child extends ExtraBase {}"],
          name: "演示：继承新类",
          body: "expect(new Child()).toBeInstanceOf(ExtraBase);",
        }),
      },
    },
  },
  {
    title: "整份引进夹具再调新函数",
    exportName: "extraNames",
    branch: {
      name: "fix/missing-namespace",
      files: {
        "names-test-fixture.ts": `${OLD_FIXTURE}${NEW_FUNCTION}`,
        "namespace.test.ts": demoTest({
          imports: [`import * as fixture ${FROM_FIXTURE}`],
          setup: ['const names = fixture.extraNames(["a"]);'],
          name: "演示：整份引进",
          body: EXPECT_NAMES,
        }),
      },
    },
  },
  {
    title: "经没改过的汇总夹具引进新函数",
    exportName: "extraNames",
    branch: {
      name: "fix/missing-through-barrel",
      files: {
        "names-test-fixture.ts": `${OLD_FIXTURE}${NEW_FUNCTION}`,
        "barrel.test.ts": demoTest({
          imports: [`import { extraNames } ${FROM_BARREL}`],
          setup: [CALL_EXTRA],
          name: "演示：经汇总夹具",
          body: EXPECT_NAMES,
        }),
      },
    },
  },
  {
    title: "旧夹具里带整份转出口",
    exportName: "extraNames",
    branch: {
      name: "fix/missing-beside-star",
      files: {
        "barrel-test-fixture.ts": `${RE_EXPORT}${NEW_FUNCTION}`,
        "star.test.ts": demoTest({
          imports: [`import { extraNames } ${FROM_BARREL}`],
          setup: [CALL_EXTRA],
          name: "演示：带整份转出口",
          body: EXPECT_NAMES,
        }),
      },
    },
  },
  {
    title: "用例里才调新函数",
    exportName: "extraNames",
    branch: {
      name: "fix/missing-in-test",
      files: {
        "names-test-fixture.ts": `${OLD_FIXTURE}${NEW_FUNCTION}`,
        "in-test.test.ts": demoTest({
          imports: [`import { extraNames } ${FROM_FIXTURE}`],
          name: "演示：用例里调",
          body: 'expect(extraNames(["a"])).toEqual(["a"]);',
        }),
      },
    },
  },
  {
    title: "用例里才比新常量",
    exportName: "EXTRA_CASES",
    branch: {
      name: "fix/missing-const-in-test",
      files: {
        "names-test-fixture.ts": `${OLD_FIXTURE}${NEW_CONST}`,
        "const-in-test.test.ts": demoTest({
          imports: [`import { EXTRA_CASES } ${FROM_FIXTURE}`],
          name: "演示：用例里比常量",
          body: 'expect(EXTRA_CASES).toEqual(["a", "b"]);',
        }),
      },
    },
  },
  {
    title: "分组的准备步骤里调新函数",
    exportName: "extraNames",
    branch: {
      name: "fix/missing-in-hook",
      files: {
        "names-test-fixture.ts": `${OLD_FIXTURE}${NEW_FUNCTION}`,
        "hook.test.ts": [
          'import { beforeAll, describe, expect, it } from "vitest";',
          `import { extraNames } ${FROM_FIXTURE}`,
          'describe("演示分组", () => {',
          "  let names: readonly string[] = [];",
          '  beforeAll(() => { names = extraNames(["a"]); });',
          `  it("演示：准备步骤里调", () => { ${EXPECT_NAMES} });`,
          "});",
          "",
        ].join("\n"),
      },
    },
  },
];

const REAL_FAILURE_NAME = "演示：旧夹具真有毛病";
const REAL_FAILURE_BESIDE_MISSING: DemoBranch = {
  name: "fix/real-failure-beside-missing",
  files: {
    "names-test-fixture.ts": `${OLD_FIXTURE.replace("return names;", 'return names.filter((name) => name !== "");')}${NEW_FUNCTION}`,
    "real-failure.test.ts": [
      'import { expect, it } from "vitest";',
      `import { extraNames, keepNames } ${FROM_FIXTURE}`,
      `it(${JSON.stringify(REAL_FAILURE_NAME)}, () => { expect(keepNames(["a", ""])).toEqual(["a"]); });`,
      'it("演示：顺带测新函数", () => { expect(extraNames(["a"])).toEqual(["a"]); });',
      "",
    ].join("\n"),
  },
};

let repo: DemoRepo;

beforeAll(async () => {
  repo = await createDemoRepo(BASE_FILES, [
    ...MISSING_EXPORT_CASES.map((item) => item.branch),
    REAL_FAILURE_BESIDE_MISSING,
  ]);
});

afterAll(async () => {
  await repo.dispose();
});

it.each(MISSING_EXPORT_CASES)("#1947 只因旧夹具缺导出而失败的不算复现：$title", async ({ branch, exportName }) => {
  const res = await repo.check(branch.name);
  expect(res.code, res.stdout).toBe(1);
  expect(res.stderr).toContain("未通过");
  const verdict = res.stderr.split("\n").find((line) => line.includes("判定结论")) ?? "";
  expect(verdict).toContain("-test-fixture.ts");
  expect(verdict).toContain(exportName);
});

it("#1947 守门：同一份测试里另有旧夹具的真毛病，顺带测新导出也照样算复现", async () => {
  const res = await repo.check(REAL_FAILURE_BESIDE_MISSING.name);
  expect(res.code, res.stderr).toBe(0);
  expect(res.stdout).toContain(REAL_FAILURE_NAME);
  expect(res.stdout).toContain("AssertionError");
});
