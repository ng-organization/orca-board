// #1947 验收打回（第二轮）：旧夹具缺导出，但报错里看不出来的，也不算复现。只看检查命令的退出码和输出。
import { afterAll, beforeAll, expect, it } from "vitest";
import { createDemoRepo, demoTest, type DemoBranch, type DemoRepo } from "./replay-demo.e2e-helper.ts";

const OLD_FIXTURE = "export function sameKinds(kinds: readonly string[]): readonly string[] {\n  return kinds;\n}\n";
const FIXED_FIXTURE = OLD_FIXTURE.replace("return kinds;", 'return kinds.filter((kind) => kind !== "");');
const NEW_FUNCTION = "export function moreKinds(kinds: readonly string[]): readonly string[] {\n  return kinds;\n}\n";
const NEW_KIND = 'export const NEW_KIND = "a";\n';
const PART_STAR = 'export * from "./part-test-fixture.ts";\n';
const KINDS_STAR = 'export * from "./kinds-test-fixture.ts";\n';
const PACKAGE_STAR = 'export * from "node:path";\n';
const CALL_NEW = 'expect(moreKinds(["a"])).toEqual(["a"]);';

interface SilentCase {
  readonly title: string;
  readonly branch: DemoBranch;
}

function silentCase(params: {
  readonly id: string;
  readonly title: string;
  readonly files: Readonly<Record<string, string>>;
  /** import 后面、from 前面那段。 */
  readonly names: string;
  readonly from?: string;
  readonly body: string;
}): SilentCase {
  const test = demoTest({
    imports: [`import ${params.names} from "./${params.from ?? "kinds-test-fixture.ts"}";`],
    name: `演示：${params.title}`,
    body: params.body,
  });
  return {
    title: params.title,
    branch: { name: `fix/silent-${params.id}`, files: { ...params.files, [`${params.id}.test.ts`]: test } },
  };
}

const SILENT_CASES: readonly SilentCase[] = [
  silentCase({
    id: "new-star",
    title: "新函数由新加的整份转出口带出来",
    files: { "kinds-test-fixture.ts": `${OLD_FIXTURE}${PART_STAR}`, "part-test-fixture.ts": NEW_FUNCTION },
    names: "{ moreKinds }",
    body: CALL_NEW,
  }),
  silentCase({
    id: "package-star",
    title: "旧夹具里整份转出一个包",
    files: { "package-star-test-fixture.ts": `${PACKAGE_STAR}${NEW_FUNCTION}` },
    names: "{ moreKinds }",
    from: "package-star-test-fixture.ts",
    body: CALL_NEW,
  }),
  silentCase({
    id: "strict-equal",
    title: "拿新常量做全等比较",
    files: { "kinds-test-fixture.ts": `${OLD_FIXTURE}${NEW_KIND}` },
    names: "{ NEW_KIND, sameKinds }",
    body: 'expect(sameKinds(["a"])[0] === NEW_KIND).toBe(true);',
  }),
  silentCase({
    id: "greater-than",
    title: "拿新数字比大小",
    files: { "kinds-test-fixture.ts": `${OLD_FIXTURE}export const FEWEST = 1;\n` },
    names: "{ FEWEST }",
    body: "expect(2).toBeGreaterThan(FEWEST);",
  }),
  silentCase({
    id: "cut-message",
    title: "缺导出的说明在断言报错里被截断",
    files: { "kinds-test-fixture.ts": `${OLD_FIXTURE}export function refuse(): void {\n  throw new Error("不收");\n}\n` },
    names: "{ refuse }",
    body: 'expect(() => { refuse(); }).toThrow("不收");',
  }),
  silentCase({
    id: "swallowed",
    title: "缺导出的报错被测试自己接住",
    files: { "kinds-test-fixture.ts": `${OLD_FIXTURE}${NEW_FUNCTION}` },
    names: "{ moreKinds }",
    body: 'const got = await Promise.resolve().then(() => moreKinds(["a"])).catch(() => []); expect(got).toEqual(["a"]);',
  }),
  silentCase({
    id: "default-export",
    title: "缺的是默认导出",
    files: { "kinds-test-fixture.ts": `${OLD_FIXTURE}export default function firstKind(): string {\n  return "a";\n}\n` },
    names: "firstKind",
    body: 'expect(firstKind()).toBe("a");',
  }),
];

const REAL_FAILURES: readonly SilentCase[] = [
  silentCase({
    id: "real-failure",
    title: "新夹具顺带多了整份转出口",
    files: { "kinds-test-fixture.ts": `${FIXED_FIXTURE}${PART_STAR}`, "part-test-fixture.ts": NEW_FUNCTION },
    names: "{ sameKinds }",
    body: 'expect(sameKinds(["a", ""])).toEqual(["a"]);',
  }),
  silentCase({
    id: "real-failure-star",
    title: "旧汇总夹具转出的函数有毛病，新版改成自己写",
    files: { "barrel-test-fixture.ts": `${KINDS_STAR}${FIXED_FIXTURE}` },
    names: "{ sameKinds }",
    from: "barrel-test-fixture.ts",
    body: 'expect(sameKinds(["a", ""])).toEqual(["a"]);',
  }),
];

let repo: DemoRepo;

beforeAll(async () => {
  repo = await createDemoRepo(
    {
      "kinds-test-fixture.ts": OLD_FIXTURE,
      "barrel-test-fixture.ts": KINDS_STAR,
      "package-star-test-fixture.ts": PACKAGE_STAR,
    },
    [...SILENT_CASES, ...REAL_FAILURES].map((item) => item.branch),
  );
});

afterAll(async () => {
  await repo.dispose();
});

it.each(SILENT_CASES)("#1947 报错里看不出缺导出的也不算复现：$title", async ({ branch }) => {
  const res = await repo.check(branch.name);
  expect(res.code, res.stdout).toBe(1);
  expect(res.stderr).toContain("未通过");
  const verdict = res.stderr.split("\n").find((line) => line.includes("判定结论")) ?? "";
  expect(verdict).toContain("-test-fixture.ts");
});

it.each(REAL_FAILURES)("#1947 守门：旧夹具真有毛病的照样算复现：$title", async ({ branch, title }) => {
  const res = await repo.check(branch.name);
  expect(res.code, res.stderr).toBe(0);
  expect(res.stdout).toContain(title);
  expect(res.stdout).toContain("AssertionError");
});
