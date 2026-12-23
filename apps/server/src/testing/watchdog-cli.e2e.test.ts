// 验收测试：#1196 标准 5——`orca watchdog status`、`feedback`、`stats` 与接口结果一致。
// 真跑 apps/cli/src/bin.ts 子进程（apps 之间不许互相引用，照 alerts rotate-vapid 的做法）。HOME / ORCA_HOME / XDG_* 全指到临时目录，
// 交办人凭证写在临时 ORCA_HOME，ORCA_URL 指向测试后台，不碰本机真凭证。
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { NOW, iso } from "../service/board-activity-1124-test-fixture.ts";
import {
  bootWatchdog, getStats, getStatus, parseFeedback, parseStats, parseStatus, stopWatchdogRigs, type WatchdogRig,
} from "./watchdog-ledger-test-fixture.ts";

afterEach(stopWatchdogRigs);

const ORCA_BIN = resolve(import.meta.dirname, "../../../cli/src/bin.ts");
const run = promisify(execFile);

/** 跑一次 `orca watchdog …`，返回标准输出；退出码不是 0 时直接报错（带标准错误）。 */
async function orcaWatchdog(rig: WatchdogRig, args: readonly string[]): Promise<string> {
  const home = join(rig.root, "cli-home");
  mkdirSync(join(home, "config"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "config", "owner-credential.json"), `${JSON.stringify({ token: rig.server.ownerToken })}\n`, { mode: 0o600 });
  const xdg = (name: string): string => join(home, "xdg", name);
  const env = {
    PATH: process.env["PATH"] ?? "", HOME: home, ORCA_HOME: home, ORCA_URL: rig.server.baseUrl, HC_SESSION: "orca-watchdog-cli-isolated",
    XDG_CONFIG_HOME: xdg("config"), XDG_DATA_HOME: xdg("data"), XDG_STATE_HOME: xdg("state"), XDG_CACHE_HOME: xdg("cache"), XDG_RUNTIME_DIR: xdg("runtime"),
  };
  return (await run(process.execPath, [ORCA_BIN, "watchdog", ...args], { cwd: home, env, timeout: 15_000 })).stdout;
}

it("标准5：orca watchdog status、feedback、stats 对运行中的后台走一遍，打印的结果与接口一致", async () => {
  const rig = await bootWatchdog({ toml: "[limits]\nstall_minutes = 7\n" });
  // 时钟不动，扫过一轮之后 status 的每个字段都不再变，才好和命令行比。
  await vi.waitFor(async () => { expect((await getStatus(rig)).lastScanAt).toBe(iso(NOW)); }, { timeout: 3_000, interval: 25 });
  const status = parseStatus(await orcaWatchdog(rig, ["status"]));
  expect(status).toMatchObject({ running: true, stallMinutes: 7 });
  expect(status).toEqual(await getStatus(rig));

  const real = parseFeedback(await orcaWatchdog(rig, [
    "feedback", "--terminal-id", "m1:t1", "--verdict", "true_stuck", "--reason-kind", "quota_prompt", "--note", "real quota box",
  ]));
  expect(real.recordedAt).toBe(iso(NOW));
  await orcaWatchdog(rig, ["feedback", "--terminal-id", "m1:t2", "--verdict", "false_positive", "--reason-kind", "silent_timeout"]);

  const stats = parseStats(await orcaWatchdog(rig, ["stats", "--window-days", "14"]));
  expect(stats).toMatchObject({ windowDays: 14, totalCount: 2, trueStuckCount: 1, falsePositiveCount: 1, falsePositiveRate: 0.5 });
  expect(stats).toEqual(await getStats(rig, { windowDays: 14 }));
});
