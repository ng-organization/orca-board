// 端到端：PR 版本或旧代码里有文件读不到（对象不存在、只剩半截）时，复现检查一律判红并点名是哪份文件，
// 不许跳过它照常下结论，也不许只报一串对象号。
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  createDemoRepo,
  demoTest,
  READ_HERE_IMPORTS,
  type DemoBranch,
  type DemoDamage,
  type DemoRepo,
} from "./replay-demo.e2e-helper.ts";

const WORKFLOW = "repo:.github/workflows/unreadable-demo.yml";

/** `product-ref.json` 由产品代码在读，不该带到旧代码上；读不到 `product-reader.ts` 就看不出这一点。 */
const BRANCH: DemoBranch = {
  name: "fix/unreadable-objects",
  files: {
    "port.ts": "export function clampPort(port: number): number {\n  return port <= 0 ? 1 : port;\n}\n",
    "product-reader.ts":
      'import { join } from "node:path";\nexport const productRef = join(import.meta.dirname, "product-ref.json");\n',
    "product-ref.json": '{ "owner": "product" }\n',
    "only-test.json": '{ "owner": "test" }\n',
    [WORKFLOW]: "name: unreadable-demo\n",
    "unreadable.test.ts": demoTest({
      imports: [...READ_HERE_IMPORTS, 'import { clampPort } from "./port.ts";'],
      name: "复现演示：测试读了产品代码也在读的数据文件",
      body: [
        'expect(readFileSync(join(import.meta.dirname, "product-ref.json"), "utf8")).toContain("product");',
        'expect(readFileSync(join(import.meta.dirname, "only-test.json"), "utf8")).toContain("test");',
        "expect(clampPort(0)).toBe(1);",
      ].join("\n  "),
    }),
  },
};

let repo: DemoRepo | undefined;

beforeAll(async () => {
  repo = await createDemoRepo(
    {
      "port.ts": "export function clampPort(port: number): number {\n  return port;\n}\n",
      "old-only.ts": 'export const oldOnly = "只在旧代码里";\n',
    },
    [BRANCH],
  );
});

afterAll(async () => {
  await repo?.dispose();
});

const CASES: readonly (DemoDamage & { readonly title: string; readonly named: string })[] = [
  { title: "产品代码文件的对象不存在", path: "product-reader.ts", how: "missing", named: "product-reader.ts" },
  { title: "产品代码文件的对象只剩半截", path: "product-reader.ts", how: "truncated", named: "product-reader.ts" },
  { title: "工作流文件的对象只剩半截", path: WORKFLOW, how: "truncated", named: "unreadable-demo.yml" },
  { title: "要带过去的测试数据的对象只剩半截", path: "only-test.json", how: "truncated", named: "only-test.json" },
  { title: "旧代码文件的对象只剩半截", side: "base", path: "old-only.ts", how: "truncated", named: "old-only.ts" },
];

it.each(CASES)("$title：判红、写明是哪份文件、收掉临时目录", async ({ named, ...damage }) => {
  if (repo === undefined) throw new Error("演示仓尚未建好");
  const res = await repo.check(BRANCH.name, damage);

  expect(res.code, res.stdout).toBe(1);
  expect(res.stderr).toContain("修 bug 旧代码失败验证执行失败：");
  expect(res.stderr).toContain(named);
  expect(res.leftoverTempDirs).toEqual([]);
});
