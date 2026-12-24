import { ESLint } from "eslint";
import { beforeAll, expect, it } from "vitest";
import {
  createSyntaxOnlyRepoEslint,
  lintMinimalTypedSamples,
  lintRepoSnippetSyntaxOnly,
  warmRepoEslint,
} from "../../testing/fixtures/eslint-runner.ts";

const syntaxEslint = createSyntaxOnlyRepoEslint();

beforeAll(async () => {
  await warmRepoEslint(syntaxEslint);
});

it("复现调研坑 1：只写注释的空 catch 能过内置 no-empty，但会被本仓规则拦下", async () => {
  const jsCode = "export function f() { try { Math.random(); } catch { /* 忽略 */ } }\n";
  const tsCode = "export function f(): void { try { Math.random(); } catch { /* 忽略 */ } }\n";

  const plainNoEmpty = new ESLint({
    overrideConfigFile: true,
    overrideConfig: [
      {
        files: ["**/*.js"],
        rules: { "no-empty": "error" },
      },
    ],
  });
  const plainResults = await plainNoEmpty.lintText(jsCode, { filePath: "sample.js" });
  expect(plainResults.flatMap((r) => r.messages)).toEqual([]);

  const repoRules = await lintRepoSnippetSyntaxOnly(
    syntaxEslint,
    tsCode,
    "packages/contract/src/index.ts",
  );
  expect(repoRules).toContain("orca/no-swallowed-error");
});

it("类型类规则：拦下 switch 漏分支、隐式布尔转换、变量遮蔽、==、导出函数漏返回类型", async () => {
  const badCode = [
    'type Kind = "a" | "b";',
    "const outer = 1;",
    "export function check(kind: Kind, text: string, n: number) {",
    "  const outer = 2;",
    "  if (text) {",
    "    if (n == outer) {",
    "      switch (kind) {",
    '        case "a":',
    "          return 1;",
    "      }",
    "    }",
    "  }",
    "  return 0;",
    "}",
    "",
  ].join("\n");

  const goodCode = [
    'type Kind = "a" | "b";',
    "export function check(kind: Kind, text: string, n: number): number {",
    "  if (text.length === 0 || n !== 2) {",
    "    return 0;",
    "  }",
    "  switch (kind) {",
    '    case "a":',
    "      return 1;",
    '    case "b":',
    "      return 2;",
    "  }",
    "}",
    "",
  ].join("\n");

  const [badRules, goodRules] = await lintMinimalTypedSamples([badCode, goodCode]);
  expect(badRules).toContain("@typescript-eslint/switch-exhaustiveness-check");
  expect(badRules).toContain("@typescript-eslint/strict-boolean-expressions");
  expect(badRules).toContain("@typescript-eslint/no-shadow");
  expect(badRules).toContain("eqeqeq");
  expect(badRules).toContain("@typescript-eslint/explicit-module-boundary-types");
  expect(goodRules).toEqual([]);
});

it("测试类规则：拦下 skip、only、无断言测试、条件断言、固定等待、mock 自身模块、retry", async () => {
  const badTest = [
    'import { expect, it, vi } from "vitest";',
    'vi.mock("./parse-json.ts");',
    'it.skip("skipped", () => { expect(1).toBe(1); });',
    'it.only("focused", () => { expect(1).toBe(1); });',
    'it("empty", () => { Math.random(); });',
    'it("cond", () => { if (Math.random() > 0) { expect(1).toBe(1); } });',
    'it("sleep", { retry: 2 }, () => { setTimeout(() => { Math.random(); }, 10); expect(1).toBe(1); });',
    "",
  ].join("\n");

  const rules = await lintRepoSnippetSyntaxOnly(
    syntaxEslint,
    badTest,
    "packages/contract/src/api-definition/parse-json.test.ts",
  );
  expect(rules).toContain("vitest/no-disabled-tests");
  expect(rules).toContain("vitest/no-focused-tests");
  expect(rules).toContain("vitest/expect-expect");
  expect(rules).toContain("vitest/no-conditional-expect");
  expect(rules).toContain("orca/no-fixed-sleep-in-test");
  expect(rules).toContain("orca/no-mock-own-modules");
  expect(rules).toContain("orca/no-test-retry");
});

it("复杂度与体积规则：拦下嵌套超过 3 层、高认知复杂度、单函数超过 60 行、单文件超过 300 行", async () => {
  const deepCode = [
    "export function deep(a: boolean, b: boolean, c: boolean, d: boolean): number {",
    "  let total = 0;",
    "  if (a) {",
    "    if (b) {",
    "      if (c) {",
    "        if (d) {",
    "          total += 1;",
    "        }",
    "      }",
    "    }",
    "  }",
    "  if (a) { if (b) { if (c) { total += 2; } } }",
    "  if (a) { if (b) { if (d) { total += 3; } } }",
    "  return total;",
    "}",
    "",
  ].join("\n");

  const deepRules = await lintRepoSnippetSyntaxOnly(
    syntaxEslint,
    deepCode,
    "packages/contract/src/index.ts",
  );
  expect(deepRules).toContain("max-depth");
  expect(deepRules).toContain("sonarjs/cognitive-complexity");

  const longFnLines: string[] = [];
  for (let idx = 0; idx < 62; idx += 1) {
    longFnLines.push(`  total += ${String(idx)};`);
  }
  const longFnCode = `export function longFn(): number {\n  let total = 0;\n${longFnLines.join("\n")}\n  return total;\n}\n`;
  expect(
    await lintRepoSnippetSyntaxOnly(syntaxEslint, longFnCode, "packages/contract/src/index.ts"),
  ).toContain("max-lines-per-function");

  const longFileLines: string[] = [];
  for (let idx = 0; idx < 305; idx += 1) {
    longFileLines.push(`export const c${String(idx)} = ${String(idx)};`);
  }
  expect(
    await lintRepoSnippetSyntaxOnly(
      syntaxEslint,
      `${longFileLines.join("\n")}\n`,
      "packages/contract/src/index.ts",
    ),
  ).toContain("max-lines");
});

it("看板 React 规则：在 apps/board/ 下启用 @eslint-react 与 react-hooks，拦下越界写法", async () => {
  const badBoardCode = [
    "declare function useState<T>(init: T): [T, (v: T) => void];",
    "declare function useEffect(fn: () => void, deps: readonly unknown[]): void;",
    "export function usePlain(x: number): number { return x + 1; }",
    "export function Panel(props: { readonly ready: boolean; readonly count: number }): number {",
    "  if (props.ready) {",
    "    const [v] = useState(0);",
    "    return v;",
    "  }",
    "  useEffect(() => {",
    "    void props.count;",
    "  }, []);",
    "  return props.count;",
    "}",
    "",
  ].join("\n");

  const rules = await lintRepoSnippetSyntaxOnly(
    syntaxEslint,
    badBoardCode,
    "apps/board/src/index.ts",
  );
  expect(rules).toContain("react-hooks/rules-of-hooks");
  expect(rules).toContain("react-hooks/exhaustive-deps");
  expect(rules).toContain("@eslint-react/no-unnecessary-use-prefix");

  const goodBoardCode = [
    "declare function useState<T>(init: T): [T, (v: T) => void];",
    "export function useCounter(): number {",
    "  const [value] = useState(0);",
    "  return value;",
    "}",
    "",
  ].join("\n");
  expect(
    await lintRepoSnippetSyntaxOnly(syntaxEslint, goodBoardCode, "apps/board/src/index.ts"),
  ).toEqual([]);
});

it("假分支规则：拦下两边一样的三元表达式与 if/else，放过两支不一样的写法", async () => {
  const fakeTernaryCode = [
    "export function normalize(work: () => string): string | null {",
    "  try {",
    "    return work();",
    "  } catch (err: unknown) {",
    "    return err instanceof Error ? null : null;",
    "  }",
    "}",
    "",
  ].join("\n");

  const fakeIfElseCode = [
    "export function pickFallback(err: unknown): string | null {",
    "  if (err instanceof Error) {",
    "    return null;",
    "  } else {",
    "    return null;",
    "  }",
    "}",
    "",
  ].join("\n");

  const distinctBranchesCode = [
    "export function describeOutcome(err: unknown, flag: boolean): string {",
    '  const detail = err instanceof Error ? err.message : "unknown";',
    "  let prefix: string;",
    "  if (flag) {",
    '    prefix = "active";',
    "  } else {",
    '    prefix = "idle";',
    "  }",
    "  return `${prefix}:${detail}`;",
    "}",
    "",
  ].join("\n");

  expect(
    await lintRepoSnippetSyntaxOnly(
      syntaxEslint,
      fakeTernaryCode,
      "packages/contract/src/index.ts",
    ),
  ).toContain("sonarjs/no-all-duplicated-branches");
  expect(
    await lintRepoSnippetSyntaxOnly(
      syntaxEslint,
      fakeIfElseCode,
      "packages/contract/src/index.ts",
    ),
  ).toContain("sonarjs/no-all-duplicated-branches");
  expect(
    await lintRepoSnippetSyntaxOnly(
      syntaxEslint,
      distinctBranchesCode,
      "packages/contract/src/index.ts",
    ),
  ).toEqual([]);
});
