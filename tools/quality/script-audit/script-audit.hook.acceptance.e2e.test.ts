// #1208 验收预写：负责人留言三、「怎么算成功」第 4 条。真跑 .githooks/pre-push；钩子里是真时钟，先用函数写一份几天前的记录来摆场景。
import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createHooksTestFixture, type HooksTestFixture } from "../../guard/scan/hooks-test-fixture.ts";
import { runAudit, script, snapshot, type FileSnapshot } from "./script-audit.acceptance-test-fixture.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const GOOD_CONFIG = 'directories = ["~/scripts"]\n';

let fx: HooksTestFixture;
let env: Record<string, string | undefined>;
let originUrl = "";

beforeEach(async () => {
  fx = await createHooksTestFixture();
  env = {
    ...fx.baseEnv,
    XDG_CONFIG_HOME: join(fx.tempDir, "xdg-config"),
    XDG_STATE_HOME: join(fx.tempDir, "xdg-state"),
    XDG_CACHE_HOME: join(fx.tempDir, "xdg-cache"),
    XDG_DATA_HOME: join(fx.tempDir, "xdg-data"),
  };
  await mkdir(join(fx.tempDir, "xdg-config/orca-board"), { recursive: true });
  await mkdir(join(fx.tempDir, "fake-home/scripts"), { recursive: true });
  await writeFile(join(fx.tempDir, "fake-home/scripts/plain.sh"), script("echo hi"));
  await configure(GOOD_CONFIG);
  // 临时目录里的裸仓库当 origin，推送网址跟它配的一样：防泄露问得到远端，不会多打改查全部历史的提示。
  originUrl = join(fx.tempDir, "origin.git");
  await fx.git(["init", "-q", "--bare", originUrl]);
  await fx.git(["remote", "add", "origin", originUrl]);
  await fx.git(["push", "-q", "origin", "main"]);
});

afterEach(async () => {
  await fx.cleanup();
});

function configure(text: string): Promise<void> {
  return writeFile(join(fx.tempDir, "xdg-config/orca-board/script-audit.toml"), text);
}

function records(): Promise<readonly FileSnapshot[]> {
  return snapshot(join(fx.tempDir, "xdg-state/orca-board"));
}

/** 摆场景：上次每周检查是几天前。返回那时的记录。 */
async function auditedDaysAgo(days: number): Promise<readonly FileSnapshot[]> {
  const seeded = await runAudit({
    weekly: true,
    env,
    homeDir: join(fx.tempDir, "fake-home"),
    now: new Date(Date.now() - days * DAY_MS),
    lookupIssue: () => Promise.reject(new Error("场景里没有记号，不该查单子")),
  });
  expect(seeded.output).toContain("没有记号");
  return records();
}

async function push(content: string): Promise<Awaited<ReturnType<HooksTestFixture["runPrePush"]>>> {
  const oldSha = await fx.git(["rev-parse", "HEAD"]);
  const newSha = await fx.commitFile("change.txt", content, "change");
  return fx.runPrePush({ url: originUrl, newSha, oldSha, env });
}

it("#1208 留言三：防泄露过了、上次是 8 天前：盘点跑了、记录更新，输出走标准错误，推送退出码 0", async () => {
  const before = await auditedDaysAgo(8);
  const result = await push("干净内容\n");
  expect(result.code, result.stderr).toBe(0);
  expect(result.stderr).toContain("没有记号");
  expect(result.stdout).toBe("");
  expect(await records()).not.toEqual(before);
});

it("#1208 怎么算成功第 4 条：上次是 6 天前：盘点不跑、不出声，推送退出码 0", async () => {
  const before = await auditedDaysAgo(6);
  const result = await push("干净内容\n");
  expect(result).toEqual({ code: 0, stdout: "", stderr: "" });
  expect(await records()).toEqual(before);
});

it("#1208 怎么算成功第 4 条：盘点配置坏了：说清哪里错，推送照常退出码 0，记录不动", async () => {
  const before = await auditedDaysAgo(8);
  await configure("directories = [");
  const result = await push("干净内容\n");
  expect(result.code, result.stderr).toBe(0);
  expect(result.stderr).toContain("script-audit.toml");
  expect(await records()).toEqual(before);
});

it("#1208 留言三、埋错「去掉防泄露失败就停」：防泄露没过时退出码 1 拦下，到期的盘点也没跑", async () => {
  const before = await auditedDaysAgo(8);
  const result = await push("主机 fake-host-alpha-88\n");
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("gitleaks 检出");
  expect(result.stderr).not.toContain("没有记号");
  expect(await records()).toEqual(before);
});
