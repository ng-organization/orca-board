// #1208 验收预写：scripts:audit 的命令入口（负责人留言二.4、二.6、二.8）。假家目录、假 XDG 目录；脚本里没有记号，不会去查 GitHub。
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { spawnCommand } from "../../testing/fixtures/guard-runner.ts";
import { createAuditSandbox, linesAbout, script, snapshot, type AuditSandbox } from "./script-audit.acceptance-test-fixture.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const ENTRY = join(REPO_ROOT, "tools/quality/audit-scripts.ts");

let box: AuditSandbox;

beforeEach(async () => {
  box = await createAuditSandbox();
  await box.write("scripts/plain.sh", script("echo hi"));
});

afterEach(async () => {
  await box.cleanup();
});

async function runEntry(...args: readonly string[]): Promise<{ readonly code: number | null; readonly output: string }> {
  const env = { PATH: process.env["PATH"], ...box.env };
  const result = await spawnCommand({ bin: process.execPath, args: [ENTRY, ...args], cwd: REPO_ROOT, env });
  return { code: result.code, output: `${result.stdout}${result.stderr}` };
}

it("#1208 留言二.4：不带参数是手动跑，完整列出、退出码 0、不写记录", async () => {
  await box.configure('directories = ["~/scripts"]');
  const result = await runEntry();
  expect(result.code, result.output).toBe(0);
  expect(linesAbout(result.output, "scripts/plain.sh")).toEqual([expect.stringContaining("没有记号")]);
  expect(await snapshot(box.stateDir)).toEqual([]);
});

it("#1208 留言二.4：--weekly 用真时钟，查一次留下记录，紧接着再跑不出声", async () => {
  await box.configure('directories = ["~/scripts"]');
  const first = await runEntry("--weekly");
  expect(first.code, first.output).toBe(0);
  expect(first.output).toContain("没有记号");
  expect(await snapshot(box.stateDir)).not.toEqual([]);
  expect(await runEntry("--weekly")).toEqual({ code: 0, output: "" });
});

it("#1208 留言二.6：配置坏了，命令退出码 1 并写清哪里错", async () => {
  await box.configure("directories = [");
  const result = await runEntry();
  expect(result.code, result.output).toBe(1);
  expect(result.output).toContain("script-audit.toml");
});
