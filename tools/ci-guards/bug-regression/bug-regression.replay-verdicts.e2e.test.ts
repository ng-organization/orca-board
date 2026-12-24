// #1696 审查返工：曾经判错的假改动，逐条从命令行跑检查。
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { spawnCommand } from "../../testing/fixtures/guard-runner.ts";
import {
  createDemoRepo,
  demoTest,
  READ_HERE_IMPORTS,
  type DemoBranch,
  type DemoRepo,
} from "./replay-demo.e2e-helper.ts";

const PORT = "export function clampPort(port: number): number {\n  return port;\n}\n";
const FIXED_PORT = "export function clampPort(port: number): number {\n  return port <= 0 ? 1 : port;\n}\n";
/** 产品代码按名字读这两个文件，所以它们不带到旧代码上。 */
const DATA_READER = 'export const files = ["port-table.toml", "settings.json"];\n';
const readHere = (file: string): string => `readFileSync(join(import.meta.dirname, "${file}"), "utf8")`;

const hookTest = (name: string, hooks: readonly string[]): string =>
  [
    'import { readFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";',
    `describe(${JSON.stringify(name)}, () => {`,
    "  let handle: { close: () => void } | undefined;",
    ...hooks,
    "});",
    "",
  ].join("\n");

const LOAD = `handle = JSON.parse(${readHere("port-table.toml")});`;
const CLOSE = "handle!.close();";

const HOOKS: DemoBranch = {
  name: "fix/describe-hooks",
  files: {
    "port-table.toml": "max = 65535\n",
    "data.ts": DATA_READER,
    "before-all.test.ts": hookTest("describe 级 beforeAll", [`beforeAll(() => { ${LOAD} });`, 'it("t", () => {});']),
    "cascade.test.ts": hookTest("连带错误", [
      `beforeEach(() => { ${LOAD} });`,
      `afterEach(() => { ${CLOSE} });`,
      'it("t", () => {});',
    ]),
    "cleanup.test.ts": hookTest("收尾连带", [`it("t", () => { ${LOAD} });`, `afterAll(() => { ${CLOSE} });`]),
    "wrapped.test.ts": demoTest({
      imports: READ_HERE_IMPORTS,
      name: "演示：缺文件被包了一层",
      body: `try { ${readHere("port-table.toml")}; } catch (cause) { throw new Error("读配置失败", { cause }); }`,
    }),
  },
};

const PAGE_FIXTURE: DemoBranch = {
  name: "fix/page-fixture",
  files: {
    "demo-pages/card.html": "<p>8080</p>\n",
    "page.test.ts": demoTest({
      imports: READ_HERE_IMPORTS,
      name: "演示：改过的页面夹具",
      body: 'expect(readFileSync(join(import.meta.dirname, "demo-pages", "card.html"), "utf8")).toContain("8080");',
    }),
  },
};

const SAME_NAME_FIXTURE: DemoBranch = {
  name: "fix/same-name-fixture",
  files: {
    "port.ts": FIXED_PORT,
    "fixtures/demo/settings.json": '{ "port": 0 }\n',
    "same-name.test.ts": demoTest({
      imports: [...READ_HERE_IMPORTS, 'import { clampPort } from "./port.ts";'],
      name: "复现演示：夹具和产品配置同名",
      body: `expect(clampPort(JSON.parse(${readHere("fixtures/demo/settings.json")}).port)).toBe(1);`,
    }),
  },
};

const NEW_HELPER: DemoBranch = {
  name: "fix/new-helper",
  files: {
    "port-test-helpers.ts": "export const PORT_UNDER_TEST = 80;\n",
    "helper.test.ts": demoTest({
      imports: ['import { clampPort } from "./port.ts";', 'import { PORT_UNDER_TEST } from "./port-test-helpers.ts";'],
      name: "演示：新增的测试助手",
      body: "expect(clampPort(PORT_UNDER_TEST)).toBe(80);",
    }),
  },
};

const OLD_PACKAGE: DemoBranch = {
  name: "fix/old-package",
  files: {
    "package.test.ts": demoTest({
      imports: ['import * as charters from "@orca-board/charters";'],
      name: "演示：早就有的仓内包没连上",
      body: "expect(charters).toBeDefined();",
    }),
  },
};

let repo: DemoRepo;

beforeAll(async () => {
  repo = await createDemoRepo(
    { "port.ts": PORT, "demo-pages/card.html": "<p>80</p>\n" },
    [HOOKS, PAGE_FIXTURE, SAME_NAME_FIXTURE, NEW_HELPER, OLD_PACKAGE],
  );
});

afterAll(async () => {
  await repo.dispose();
});

it("describe 级钩子缺文件、连带错误、包一层的缺文件都不算复现", async () => {
  const res = await repo.check(HOOKS.name);
  expect(res.code, res.stdout).toBe(1);
  expect(res.stderr).toContain("都不算复现");
  expect(res.stderr).toContain("port-table.toml");
});

it.each([PAGE_FIXTURE, NEW_HELPER])("改过的页面夹具、新增的测试助手带得过去，旧代码上全过（$name）", async ({ name }) => {
  const res = await repo.check(name);
  expect(res.code, res.stdout).toBe(1);
  expect(res.stderr).toContain("在合并基准的旧代码上全部通过");
});

it("夹具位置里的文件和产品配置同名也照带，真复现照旧通过", async () => {
  const res = await repo.check(SAME_NAME_FIXTURE.name);
  expect(res.code, res.stderr).toBe(0);
  expect(res.stdout).toContain("AssertionError");
});

it("早就有的仓内包装不上不算复现", async () => {
  const res = await repo.check(OLD_PACKAGE.name);
  expect(res.code, res.stdout).toBe(1);
  expect(res.stderr).toContain("装不上模块：@orca-board/charters");
});

it("不写 --head 时用当前提交上的测试，不是旧代码工作树里的", async () => {
  const root = await mkdtemp(join(tmpdir(), "orca-bug-replay-head-"));
  const source = resolve(import.meta.dirname, "../../..");
  const git = async (cwd: string, args: readonly string[], stdin?: string): Promise<string> => {
    const res = await spawnCommand({ bin: "git", args, cwd, env: process.env, ...(stdin === undefined ? {} : { stdin }) });
    expect(res.code, res.stderr).toBe(0);
    return res.stdout.trim();
  };
  const repoDir = join(root, "repo.git");
  await git(source, ["clone", "--bare", "--shared", source, repoDir]);
  const base = await git(repoDir, ["rev-parse", "HEAD"]);
  const content = demoTest({ name: "演示：默认提交", body: "expect(1).toBe(2);" });
  const stream = [
    "commit refs/heads/demo-head",
    "committer Test Bot <test@example.com> 1700000000 +0000",
    "data 4\ndemo",
    `from ${base}`,
    "M 100644 inline packages/contract/src/demo-replay/head.test.ts",
    `data ${String(Buffer.byteLength(content))}\n${content}`,
    "",
  ].join("\n");
  await git(repoDir, ["fast-import"], stream);
  await git(repoDir, ["symbolic-ref", "HEAD", "refs/heads/demo-head"]);

  const res = await spawnCommand({
    bin: process.execPath,
    args: [join(import.meta.dirname, "check-bug-regression.ts"), "--cwd", repoDir, "--merge-base", base],
    cwd: source,
    env: { ...process.env, GITHUB_STEP_SUMMARY: "" },
  });
  await rm(root, { recursive: true, force: true });
  expect(res.code, res.stderr).toBe(0);
  expect(res.stdout).toContain("演示：默认提交");
});
