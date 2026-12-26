// #1947 验收打回（第三轮）：补齐缺导出再跑一遍的对照，不能被绕过，也不能误伤旧夹具的真毛病。只看检查命令的退出码和输出。
import { afterAll, beforeAll, expect, it } from "vitest";
import { createDemoRepo, demoTest, type DemoBranch, type DemoRepo } from "./replay-demo.e2e-helper.ts";

const DOOR_FIXTURE = "let open = false;\nexport function openDoor(): void {\n  open = true;\n}\n";
const ASSERT_CLOSED = 'export function assertClosed(): void {\n  if (open) throw new Error("没关");\n}\n';
const ASSERT_CLOSED_LATER = ASSERT_CLOSED.replace("export function", "export async function").replace("void", "Promise<void>");

const MARK_FIXTURE = 'export function leaveMark(): void {\n  process.env["DEMO_MARK"] = "脏";\n}\n';
const CLEANED_FIXTURE = `import { afterEach } from "vitest";
${MARK_FIXTURE}afterEach(() => {
  process.env["DEMO_MARK"] = "";
});
export const CLEAN_MARK = "";
`;
const MARK_TESTS = [
  'it("演示：先弄脏", () => {',
  "  leaveMark();",
  '  expect(process.env["DEMO_MARK"]).toBe("脏");',
  "});",
  'it("演示：上一条弄脏的要收干净", () => {',
  '  expect(process.env["DEMO_MARK"]).toBe("");',
  "});",
];

interface ControlCase {
  readonly title: string;
  readonly branch: DemoBranch;
}

const NOT_REPRODUCED: readonly ControlCase[] = [
  {
    title: "新函数读旧夹具记着的状态，说明在断言报错里被截断",
    branch: {
      name: "fix/control-state-throw",
      files: {
        "door-test-fixture.ts": `${DOOR_FIXTURE}${ASSERT_CLOSED}`,
        "door-throw.test.ts": demoTest({
          imports: ['import { assertClosed, openDoor } from "./door-test-fixture.ts";'],
          name: "演示：开着门就报错",
          body: 'openDoor(); expect(() => { assertClosed(); }).toThrow("没关");',
        }),
      },
    },
  },
  {
    title: "新的异步函数读旧夹具记着的状态，说明在断言报错里被截断",
    branch: {
      name: "fix/control-state-reject",
      files: {
        "door-test-fixture.ts": `${DOOR_FIXTURE}${ASSERT_CLOSED_LATER}`,
        "door-reject.test.ts": demoTest({
          imports: ['import { assertClosed, openDoor } from "./door-test-fixture.ts";'],
          name: "演示：开着门就异步报错",
          body: 'openDoor(); await expect((async () => assertClosed())()).rejects.toThrow("没关");',
        }),
      },
    },
  },
  {
    title: "拿默认导出的新常量做全等比较",
    branch: {
      name: "fix/control-default-equal",
      files: {
        "door-test-fixture.ts": `${DOOR_FIXTURE}const KIND = "a";\nexport default KIND;\n`,
        "door-default.test.ts": demoTest({
          imports: ['import KIND from "./door-test-fixture.ts";'],
          name: "演示：默认导出的常量",
          body: 'expect(["a"].includes(KIND)).toBe(true);',
        }),
      },
    },
  },
];

const REAL_FAILURES: readonly ControlCase[] = [
  {
    title: "旧夹具少了收尾清理，新版顺带多一个没人用的导出",
    branch: {
      name: "fix/control-cleanup-unused",
      files: {
        "mark-test-fixture.ts": CLEANED_FIXTURE,
        "mark-unused.test.ts": [
          'import { expect, it } from "vitest";',
          'import { leaveMark } from "./mark-test-fixture.ts";',
          ...MARK_TESTS,
          "",
        ].join("\n"),
      },
    },
  },
  {
    title: "旧夹具少了收尾清理，另一条用例用到新导出",
    branch: {
      name: "fix/control-cleanup-used",
      files: {
        "mark-test-fixture.ts": CLEANED_FIXTURE,
        "mark-used.test.ts": [
          'import { expect, it } from "vitest";',
          'import { CLEAN_MARK, leaveMark } from "./mark-test-fixture.ts";',
          ...MARK_TESTS,
          'it("演示：用到新导出", () => {',
          '  expect(`${CLEAN_MARK}净`).toBe("净");',
          "});",
          "",
        ].join("\n"),
      },
    },
  },
];

let repo: DemoRepo;

beforeAll(async () => {
  repo = await createDemoRepo(
    { "door-test-fixture.ts": DOOR_FIXTURE, "mark-test-fixture.ts": MARK_FIXTURE },
    [...NOT_REPRODUCED, ...REAL_FAILURES].map((item) => item.branch),
  );
});

afterAll(async () => {
  await repo.dispose();
});

it.each(NOT_REPRODUCED)("#1947 只因旧夹具缺导出才红的不算复现：$title", async ({ branch }) => {
  const res = await repo.check(branch.name);
  expect(res.code, res.stdout).toBe(1);
  const verdict = res.stderr.split("\n").find((line) => line.includes("判定结论")) ?? "";
  expect(verdict).toContain("door-test-fixture.ts");
});

it.each(REAL_FAILURES)("#1947 守门：旧夹具的真毛病不被新版夹具的收尾盖住：$title", async ({ branch }) => {
  const res = await repo.check(branch.name);
  expect(res.code, res.stderr).toBe(0);
  expect(res.stdout).toContain("演示：上一条弄脏的要收干净");
});
