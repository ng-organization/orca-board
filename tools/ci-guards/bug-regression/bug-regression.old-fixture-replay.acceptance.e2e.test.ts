// #1947 验收预写：只改测试代码时，原来就有的夹具留旧版再回放一遍。只看检查命令的退出码和输出。
import { afterAll, beforeAll, expect, it } from "vitest";
import { createDemoRepo, demoTest, type DemoBranch, type DemoRepo } from "./replay-demo.e2e-helper.ts";

const PASSED_ON_OLD = "在合并基准的旧代码上全部通过";
const LEFT_OLD_PATTERN = /留.{0,4}旧|旧夹具|旧版/u;

const BUGGY_PORT = "export function clampPort(port: number): number {\n  return port;\n}\n";

const WISH_BASE_FIXTURE = `export interface DemoCmd {
  readonly name: string;
  readonly body: string;
}

export function listRunnable(cmds: readonly DemoCmd[]): readonly string[] {
  return cmds.map((cmd) => cmd.name);
}
`;

const WISH_FIXED_FIXTURE = `export interface DemoCmd {
  readonly name: string;
  readonly body: string;
}

export function listRunnable(cmds: readonly DemoCmd[]): readonly string[] {
  return cmds.filter((cmd) => !/^#!.*\\nexec 'wish'/u.test(cmd.body)).map((cmd) => cmd.name);
}
`;

const POOL_BASE_FIXTURE = `export function runAll<T>(tasks: readonly Promise<T>[]): Promise<T[]> {
  return Promise.all(tasks);
}
`;

const POOL_FIXED_FIXTURE = `export async function runAll<T>(tasks: readonly Promise<T>[]): Promise<T[]> {
  const settled = await Promise.allSettled(tasks);
  const values: T[] = [];
  let hasError = false;
  let firstError: unknown;
  for (const item of settled) {
    if (item.status === "rejected") {
      if (!hasError) {
        hasError = true;
        firstError = item.reason;
      }
    } else {
      values.push(item.value);
    }
  }
  if (hasError) throw firstError;
  return values;
}

export function runPool<T>(tasks: readonly Promise<T>[]): Promise<T[]> {
  return runAll(tasks);
}
`;

const BASE_FILES = {
  "port.ts": BUGGY_PORT,
  "wish-test-fixture.ts": WISH_BASE_FIXTURE,
  "pool-test-fixture.ts": POOL_BASE_FIXTURE,
};

const WISH_TEST_NAME = "演示：不跑起图形程序的子命令";
const WISH_FIX: DemoBranch = {
  name: "fix/fixture-wish",
  files: {
    "wish-test-fixture.ts": WISH_FIXED_FIXTURE,
    "wish.test.ts": demoTest({
      imports: ['import { listRunnable } from "./wish-test-fixture.ts";'],
      name: WISH_TEST_NAME,
      body: 'expect(listRunnable([{ name: "gui--askpass", body: "#!/bin/sh\\nexec \'wish\' \\"$0\\"" }, { name: "status", body: "echo ok" }])).toEqual(["status"]);',
    }),
  },
};

const POOL_TEST_NAME = "演示：一个失败后等还在跑的结束再抛";
const POOL_FIX: DemoBranch = {
  name: "fix/fixture-pool",
  files: {
    "pool-test-fixture.ts": POOL_FIXED_FIXTURE,
    "pool.test.ts": [
      'import { expect, it } from "vitest";',
      'import { runAll } from "./pool-test-fixture.ts";',
      "",
      `it(${JSON.stringify(POOL_TEST_NAME)}, async () => {`,
      "  const slow = Promise.withResolvers<string>();",
      "  const fast = Promise.withResolvers<string>();",
      "  let settled = false;",
      "  const pending = runAll([fast.promise, slow.promise]).catch(() => {",
      "    settled = true;",
      "  });",
      '  fast.reject(new Error("先失败"));',
      "  await new Promise((resolve) => { setTimeout(resolve, 0); });",
      "  const settledBeforeSlow = settled;",
      '  slow.resolve("慢的完成");',
      "  await pending;",
      "  expect(settledBeforeSlow).toBe(false);",
      "});",
      "",
      'it("演示：同时测夹具新增导出的 runPool", async () => {',
      '  const mod: Record<string, unknown> = await import("./pool-test-fixture.ts");',
      '  if (typeof mod["runPool"] !== "function") throw new Error("pool-test-fixture.ts 尚未导出 runPool");',
      '  await expect(mod["runPool"]([Promise.resolve("ok")])).resolves.toEqual(["ok"]);',
      "});",
      "",
    ].join("\n"),
  },
};

const NEW_AND_OLD_TEST_NAME = "演示：新加夹具照带、旧夹具留旧版";
const NEW_AND_OLD_FIXTURE: DemoBranch = {
  name: "fix/fixture-mixed-new-and-old",
  files: {
    "wish-test-fixture.ts": WISH_FIXED_FIXTURE,
    "wish-cases-test-fixture.ts":
      'export const SAMPLE_CMDS = [{ name: "gui--askyesno", body: "#!/bin/sh\\nexec \'wish\' \\"$0\\"" }, { name: "log", body: "echo ok" }];\n',
    "wish-with-new-fixture.test.ts": demoTest({
      imports: [
        'import { SAMPLE_CMDS } from "./wish-cases-test-fixture.ts";',
        'import { listRunnable } from "./wish-test-fixture.ts";',
      ],
      name: NEW_AND_OLD_TEST_NAME,
      body: 'expect(listRunnable(SAMPLE_CMDS)).toEqual(["log"]);',
    }),
  },
};

const MISSING_EXPORT_FIXTURE: DemoBranch = {
  name: "fix/fixture-missing-export",
  files: {
    "wish-test-fixture.ts": `${WISH_FIXED_FIXTURE}export function extraFilter(cmds: readonly string[]): readonly string[] {\n  return cmds.filter((cmd) => !cmd.startsWith("gui"));\n}\n`,
    "wish-missing-export.test.ts": demoTest({
      imports: ['import { extraFilter } from "./wish-test-fixture.ts";'],
      setup: ['const filtered = extraFilter(["gui", "status"]);'],
      name: "演示：只因旧夹具缺导出而整份加载失败",
      body: 'expect(filtered).toEqual(["status"]);',
    }),
  },
};

const STILL_GREEN_FIXTURE: DemoBranch = {
  name: "fix/fixture-still-green",
  files: {
    "wish-test-fixture.ts": `${WISH_BASE_FIXTURE}// 无关改动\n`,
    "wish-green.test.ts": demoTest({
      imports: ['import { listRunnable } from "./wish-test-fixture.ts";'],
      name: "演示：旧夹具上也全绿",
      body: 'expect(listRunnable([{ name: "status", body: "echo ok" }])).toEqual(["status"]);',
    }),
  },
};

const PRODUCT_AND_FIXTURE_GREEN: DemoBranch = {
  name: "fix/product-and-fixture-green",
  files: {
    "port.ts": "export function clampPort(port: number): number {\n  return Number(port);\n}\n",
    "wish-test-fixture.ts": WISH_FIXED_FIXTURE,
    "mixed-green.test.ts": demoTest({
      imports: ['import { clampPort } from "./port.ts";', 'import { listRunnable } from "./wish-test-fixture.ts";'],
      name: "演示：产品和夹具一起改、旧代码带新夹具全绿",
      body: 'expect([clampPort(80), listRunnable([{ name: "gui--askpass", body: "#!/bin/sh\\nexec \'wish\' \\"$0\\"" }])]).toEqual([80, []]);',
    }),
  },
};

const PRODUCT_AND_FIXTURE_NEW_EXPORT: DemoBranch = {
  name: "fix/product-and-fixture-new-export",
  files: {
    "port.ts": `${BUGGY_PORT}export const describePort = (port: number): string => \`port \${String(port)}\`;\n`,
    "wish-test-fixture.ts": WISH_FIXED_FIXTURE,
    "mixed-new-export.test.ts": demoTest({
      imports: ['import { describePort } from "./port.ts";', 'import { listRunnable } from "./wish-test-fixture.ts";'],
      setup: ["const label = describePort(80);"],
      name: "演示：产品新增导出且同时改夹具",
      body: 'expect([label, listRunnable([{ name: "status", body: "echo ok" }])]).toEqual(["port 80", ["status"]]);',
    }),
  },
};

function carriedLine(report: string): string {
  return report.split("\n").find((line) => line.includes("一起带过去的")) ?? "";
}

let repo: DemoRepo;

beforeAll(async () => {
  repo = await createDemoRepo(BASE_FILES, [
    WISH_FIX,
    POOL_FIX,
    NEW_AND_OLD_FIXTURE,
    MISSING_EXPORT_FIXTURE,
    STILL_GREEN_FIXTURE,
    PRODUCT_AND_FIXTURE_GREEN,
    PRODUCT_AND_FIXTURE_NEW_EXPORT,
  ]);
});

afterAll(async () => {
  await repo.dispose();
});

it("#1947 照 #1861 造例：只改现有夹具和测试、旧夹具留旧版后断言失败判复现，报告写明留旧版夹具", async () => {
  const res = await repo.check(WISH_FIX.name);
  expect(res.code, res.stderr).toBe(0);
  expect(res.stdout).toContain(WISH_TEST_NAME);
  expect(res.stdout).toContain("AssertionError");
  expect(res.stdout).toContain("wish-test-fixture.ts");
  expect(res.stdout).toMatch(LEFT_OLD_PATTERN);
  expect(carriedLine(res.stdout)).not.toContain("wish-test-fixture.ts");
});

it("#1947 照 #1937 造例：夹具修毛病并新增导出，真实断言失败与缺导出用例并存时判复现", async () => {
  const res = await repo.check(POOL_FIX.name);
  expect(res.code, res.stderr).toBe(0);
  expect(res.stdout).toContain(POOL_TEST_NAME);
  expect(res.stdout).toContain("AssertionError");
  expect(res.stdout).toContain("pool-test-fixture.ts");
  expect(res.stdout).toMatch(LEFT_OLD_PATTERN);
  expect(carriedLine(res.stdout)).not.toContain("pool-test-fixture.ts");
});

it("#1947 新加的夹具照旧带过去，原来就有的夹具留旧版", async () => {
  const res = await repo.check(NEW_AND_OLD_FIXTURE.name);
  expect(res.code, res.stderr).toBe(0);
  expect(res.stdout).toContain(NEW_AND_OLD_TEST_NAME);
  expect(res.stdout).toContain("AssertionError");
  expect(res.stdout).not.toContain("Cannot find module");
  expect(carriedLine(res.stdout)).toContain("wish-cases-test-fixture.ts");
  expect(carriedLine(res.stdout)).not.toContain("wish-test-fixture.ts");
  expect(res.stdout).toContain("wish-test-fixture.ts");
  expect(res.stdout).toMatch(LEFT_OLD_PATTERN);
});

it("#1947 只因旧夹具缺导出整份加载不起来的，不算复现，写清夹具名和缺失导出名", async () => {
  const res = await repo.check(MISSING_EXPORT_FIXTURE.name);
  expect(res.code, res.stdout).toBe(1);
  expect(res.stderr).toContain("未通过");
  expect(res.stderr).not.toContain(PASSED_ON_OLD);
  expect(res.stderr).toContain("wish-test-fixture.ts");
  expect(res.stderr).toContain("extraFilter");
});

it("#1947 只改夹具、测试在旧夹具上也全绿的，照旧拦", async () => {
  const res = await repo.check(STILL_GREEN_FIXTURE.name);
  expect(res.code, res.stdout).toBe(1);
  expect(res.stderr).toContain("未通过");
  expect(res.stderr).toContain(PASSED_ON_OLD);
});

it("#1947 产品代码和夹具一起改、旧代码带新夹具全绿的，照旧拦（不走留旧版回放）", async () => {
  const res = await repo.check(PRODUCT_AND_FIXTURE_GREEN.name);
  expect(res.code, res.stdout).toBe(1);
  expect(res.stderr).toContain("未通过");
  expect(res.stderr).toContain(PASSED_ON_OLD);
  expect(res.stderr).not.toMatch(/留.{0,4}旧版|旧夹具/u);
});

it("#1947 产品代码和夹具一起改、因产品新增导出加载失败的，照旧通过", async () => {
  const res = await repo.check(PRODUCT_AND_FIXTURE_NEW_EXPORT.name);
  expect(res.code, res.stderr).toBe(0);
  expect(res.stdout).toContain("（通过）");
  expect(res.stdout).not.toMatch(/留.{0,4}旧版|旧夹具/u);
});
