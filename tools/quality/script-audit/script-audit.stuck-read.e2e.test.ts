// 读盘卡死（配置是个没人写的管道文件）时，命令也要按时结束。时限在程序里是 25 秒，这里换成 200 毫秒的小入口来跑。
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
import { spawnCommand } from "../../testing/fixtures/guard-runner.ts";
import { createAuditSandbox, snapshot, type AuditSandbox } from "./script-audit.acceptance-test-fixture.ts";

const ENTRY = resolve(import.meta.dirname, "../audit-scripts.ts");

let box: AuditSandbox;

beforeEach(async () => {
  box = await createAuditSandbox();
});

afterEach(async () => {
  await box.cleanup();
});

it("配置读不出来也按时结束，说明没查完，不写记录", async () => {
  await mkdir(dirname(box.configFile), { recursive: true });
  await promisify(execFile)("mkfifo", [box.configFile]);
  const launcher = join(box.root, "launch.mjs");
  await writeFile(launcher, `import { runAuditCommand } from ${JSON.stringify(ENTRY)};\nawait runAuditCommand(["--weekly"], 200);\n`);
  const env = { PATH: process.env["PATH"], ...box.env };
  const result = await spawnCommand({ bin: process.execPath, args: [launcher], cwd: box.root, env });
  expect(result.stdout).toContain("没查完");
  expect(await snapshot(box.stateDir)).toEqual([]);
});
