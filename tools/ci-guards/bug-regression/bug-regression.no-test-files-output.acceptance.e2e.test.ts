// #1977 验收测试（端到端）：改了产品代码的 PR 走标准回放时，用例名、断言报错、日志带目标字样仍判复现；
// 测试文件不在收录路径里时照旧判 not_executed。只看检查命令的退出码和输出。
import { afterAll, beforeAll, expect, it } from "vitest";
import { createDemoRepo, type DemoBranch, type DemoRepo } from "./replay-demo.e2e-helper.ts";

const BUGGY_PORT = "export function clampPort(port: number): number {\n  return port;\n}\n";
const FIXED_PORT = "export function clampPort(port: number): number {\n  return port <= 0 ? 1 : port;\n}\n";

const PHRASE_EXPR = '["No test", "files found"].join(" ")';
const LINE_EXPR = '["No test", "files found, exiting with code 1"].join(" ")';
const STANDARD_REPLAY_LABEL = "回放方式：标准回放";
const NOT_EXECUTED_REASON = "未实际执行任何测试套件（可能测试文件不在 vitest.config.ts 收录路径内";
const RETRY_HINT = "请将测试放到受管目录后重试";

function verdictLine(output: string): string {
  return output.split("\n").find((line) => line.includes("判定结论")) ?? "";
}

interface ReproducedBranchCase {
  readonly title: string;
  readonly branch: DemoBranch;
}

const REPRODUCED_CASES: readonly ReproducedBranchCase[] = [
  {
    title: "用例名里带目标字样",
    branch: {
      name: "fix/phrase-in-name",
      files: {
        "port.ts": FIXED_PORT,
        "phrase-in-name.test.ts": [
          'import { expect, it } from "vitest";',
          'import { clampPort } from "./port.ts";',
          `const target = ${PHRASE_EXPR};`,
          "it(`复现演示：${target}`, () => {",
          "  expect(clampPort(0)).toBe(1);",
          "});",
          "",
        ].join("\n"),
      },
    },
  },
  {
    title: "断言报错里带目标字样",
    branch: {
      name: "fix/phrase-in-assertion",
      files: {
        "port.ts": FIXED_PORT,
        "phrase-in-assertion.test.ts": [
          'import { expect, it } from "vitest";',
          'import { clampPort } from "./port.ts";',
          `const target = ${PHRASE_EXPR};`,
          'it("复现演示：端口报错消息", () => {',
          '  expect(clampPort(0) === 1 ? "ok" : target).toBe("ok");',
          "});",
          "",
        ].join("\n"),
      },
    },
  },
  {
    title: "标准输出日志里整行打印了 Vitest 原文",
    branch: {
      name: "fix/phrase-in-stdout-log",
      files: {
        "port.ts": FIXED_PORT,
        "phrase-in-stdout-log.test.ts": [
          'import { expect, it } from "vitest";',
          'import { clampPort } from "./port.ts";',
          `const targetLine = ${LINE_EXPR};`,
          'it("复现演示：打印日志后断言失败", () => {',
          "  console.log(targetLine);",
          "  expect(clampPort(0)).toBe(1);",
          "});",
          "",
        ].join("\n"),
      },
    },
  },
  {
    title: "错误输出日志里整行打印了 Vitest 原文",
    branch: {
      name: "fix/phrase-in-stderr-log",
      files: {
        "port.ts": FIXED_PORT,
        "phrase-in-stderr-log.test.ts": [
          'import { expect, it } from "vitest";',
          'import { clampPort } from "./port.ts";',
          `const targetLine = ${LINE_EXPR};`,
          'it("复现演示：打印错误日志后断言失败", () => {',
          "  console.error(targetLine);",
          "  expect(clampPort(0)).toBe(1);",
          "});",
          "",
        ].join("\n"),
      },
    },
  },
];

const OUTSIDE_INCLUDE_FILE = "docs/stray-1977.test.ts";
const OUTSIDE_INCLUDE: DemoBranch = {
  name: "fix/outside-include-1977",
  files: {
    "port.ts": FIXED_PORT,
    [`repo:${OUTSIDE_INCLUDE_FILE}`]: [
      'import { expect, it } from "vitest";',
      'it("不在收录路径里的测试", () => {',
      "  expect(1).toBe(2);",
      "});",
      "",
    ].join("\n"),
  },
};

let repo: DemoRepo;

beforeAll(async () => {
  repo = await createDemoRepo(
    { "port.ts": BUGGY_PORT },
    [...REPRODUCED_CASES.map((item) => item.branch), OUTSIDE_INCLUDE],
  );
});

afterAll(async () => {
  await repo.dispose();
});

it.each(REPRODUCED_CASES)(
  "#1977 有产品代码改动走标准回放且测试在旧代码上红的，判复现：$title",
  async ({ branch }) => {
    const res = await repo.check(branch.name);
    expect(res.code, verdictLine(res.stderr)).toBe(0);
    expect(res.stdout).toContain("（通过）");
    expect(res.stdout).toContain(STANDARD_REPLAY_LABEL);
    expect(res.stdout).toContain("AssertionError");
  },
);

it("#1977 守门：有产品代码改动但测试文件不在收录路径里，照旧判未执行且报错不变", async () => {
  const res = await repo.check(OUTSIDE_INCLUDE.name);
  expect(res.code, res.stdout).toBe(1);
  expect(res.stderr).toContain("未通过");
  expect(res.stderr).toContain(NOT_EXECUTED_REASON);
  expect(res.stderr).toContain(OUTSIDE_INCLUDE_FILE);
  expect(res.stderr).toContain(RETRY_HINT);
  expect(res.stderr).not.toContain("未产出 Vitest 报告");
});
