// 验收测试：#1196 标准 1、2、3、4、6——误报台账与 watchdog.status / feedback / stats 三个接口。
// 黑盒：真后台 + 内存假 herdr-core + 可拨的后台时钟，只看 HTTP 返回与重启后还在不在。命令行见 watchdog-cli.e2e.test.ts，
// 接口字段约定见 watchdog-ledger-test-fixture.ts 文件头。
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { issueHookToken, issueRoleToken } from "../device-pairing-test-fixture.ts";
import { MIN, NOW, iso } from "../service/board-activity-1124-test-fixture.ts";
import {
  bootWatchdog, callWatchdog, getStats, getStatus, sendFeedback, stopWatchdogRigs, type WatchdogInput, type WatchdogRig,
} from "./watchdog-ledger-test-fixture.ts";

afterEach(stopWatchdogRigs);

const DAY = 24 * 60 * MIN;
const SETTLE = { timeout: 3_000, interval: 25 } as const;

const stuck = (reasonKind: string): WatchdogInput => ({ terminalId: "m1:t1", verdict: "true_stuck", reasonKind });
const falseAlarm = (reasonKind: string): WatchdogInput => ({ terminalId: "m1:t2", verdict: "false_positive", reasonKind });

async function reportAt(rig: WatchdogRig, atMs: number, inputs: readonly WatchdogInput[]): Promise<void> {
  rig.scene.clock.nowMs = atMs;
  for (const input of inputs) await sendFeedback(rig, input);
  rig.scene.clock.nowMs = NOW;
}

it("标准1：watchdog.feedback 记下回报，返回各自的记录号与后台时间", async () => {
  const rig = await bootWatchdog();
  const first = await sendFeedback(rig, { ...falseAlarm("silent_timeout"), note: "底下在跑测试，不是卡住" });
  expect(first.recordedAt).toBe(iso(NOW));
  rig.scene.clock.nowMs = NOW + 5 * MIN;
  const second = await sendFeedback(rig, { terminalId: "m1:t1", verdict: "true_stuck" });
  expect(second.recordedAt, "时间取自后台时钟").toBe(iso(NOW + 5 * MIN));
  expect(second.id).not.toBe(first.id);
  expect(await getStats(rig), "原因和备注都可以不填，照样记下").toMatchObject({ totalCount: 2, trueStuckCount: 1, falsePositiveCount: 1 });
});

it("标准1：verdict 不合法、缺 verdict 或缺 terminalId 时返回 400，且不记进台账", async () => {
  const rig = await bootWatchdog();
  const bad: readonly WatchdogInput[] = [{ terminalId: "m1:t1", verdict: "maybe" }, { terminalId: "m1:t1" }, { verdict: "true_stuck" }];
  for (const input of bad) expect((await callWatchdog(rig.server, "feedback", input)).status, JSON.stringify(input)).toBe(400);
  expect((await getStats(rig)).totalCount).toBe(0);
});

it("标准2：watchdog.stats 默认只算最近 7 天，次数、误报率、按原因分组都准确；windowDays 可改窗口", async () => {
  const rig = await bootWatchdog();
  await reportAt(rig, NOW - 10 * DAY, [stuck("quota_prompt")]);
  await reportAt(rig, NOW - 7 * DAY - MIN, [falseAlarm("silent_timeout")]);
  await reportAt(rig, NOW - 7 * DAY + MIN, [stuck("silent_timeout")]);
  await reportAt(rig, NOW - 3 * DAY, [falseAlarm("silent_timeout"), falseAlarm("quota_prompt")]);
  await reportAt(rig, NOW - 60 * MIN, [stuck("approval_prompt"), stuck("silent_timeout")]);

  const week = await getStats(rig);
  expect(week).toMatchObject({ windowDays: 7, totalCount: 5, trueStuckCount: 3, falsePositiveCount: 2 });
  expect(week.falsePositiveRate).toBeCloseTo(2 / 5, 6);
  expect(week.byReason).toMatchObject({
    silent_timeout: { totalCount: 3, trueStuckCount: 2, falsePositiveCount: 1 },
    quota_prompt: { totalCount: 1, trueStuckCount: 0, falsePositiveCount: 1 },
    approval_prompt: { totalCount: 1, trueStuckCount: 1, falsePositiveCount: 0 },
  });

  const fortnight = await getStats(rig, { windowDays: 14 });
  expect(fortnight).toMatchObject({ windowDays: 14, totalCount: 7, trueStuckCount: 4, falsePositiveCount: 3 });
  expect(fortnight.falsePositiveRate).toBeCloseTo(3 / 7, 6);
  expect(fortnight.byReason).toMatchObject({
    silent_timeout: { totalCount: 4, trueStuckCount: 2, falsePositiveCount: 2 },
    quota_prompt: { totalCount: 2, trueStuckCount: 1, falsePositiveCount: 1 },
  });
  expect(await getStats(rig, { windowDays: 1 })).toMatchObject({ windowDays: 1, totalCount: 2, falsePositiveCount: 0, falsePositiveRate: 0 });
});

it("标准2：一条记录都没有时，各项次数与误报率都是 0", async () => {
  const rig = await bootWatchdog();
  expect(await getStats(rig)).toMatchObject({ windowDays: 7, totalCount: 0, trueStuckCount: 0, falsePositiveCount: 0, falsePositiveRate: 0 });
});

it("标准3：并发提交 40 条一条不少、记录号不重复；同一数据目录停掉后台再起，仍是 40 条，还能接着记", async () => {
  const first = await bootWatchdog();
  const inputs = Array.from(Array(40).keys(), (i) => ({ ...(i % 4 === 0 ? falseAlarm("silent_timeout") : stuck("quota_prompt")), note: `n${String(i)}` }));
  const replies = await Promise.all(inputs.map((input) => sendFeedback(first, input)));
  expect(new Set(replies.map((reply) => reply.id)).size).toBe(40);
  const before = await getStats(first);
  expect(before).toMatchObject({ totalCount: 40, trueStuckCount: 30, falsePositiveCount: 10, falsePositiveRate: 0.25 });
  await first.stop();

  const second = await bootWatchdog({ root: first.root });
  expect(await getStats(second), "重启前后统计一致").toEqual(before);
  await sendFeedback(second, stuck("quota_prompt"));
  expect((await getStats(second)).totalCount).toBe(41);
});

/** 把数据目录里所有文件中的 `text` 换成等长的 `#`：不管台账是什么文件格式，结构都还完整，只有这个值不合法。返回改了几处。 */
function defaceEverywhere(root: string, text: string): number {
  let hits = 0;
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    const bytes = readFileSync(file);
    const before = hits;
    for (let at = bytes.indexOf(text); at !== -1; at = bytes.indexOf(text, at)) {
      bytes.fill("#", at, at + Buffer.byteLength(text));
      hits += 1;
    }
    if (hits > before) writeFileSync(file, bytes);
  }
  return hits;
}

it("标准3：台账里有一条坏记录时后台照样能起，其余记录照样计入，之后再记、再重启也不丢", async () => {
  // 坏的那条报的是已经退出的终端：编号只出现在台账里，弄坏它不会连带弄坏别的数据。
  const goneTerminal = "m1:t987654321";
  const first = await bootWatchdog();
  await sendFeedback(first, stuck("quota_prompt"));
  await sendFeedback(first, { terminalId: goneTerminal, verdict: "true_stuck", reasonKind: "unexpected_exit" });
  await sendFeedback(first, falseAlarm("silent_timeout"));
  await first.stop();
  expect(defaceEverywhere(first.root, goneTerminal), "数据目录里找得到那条记录").toBeGreaterThan(0);

  const good = {
    quota_prompt: { totalCount: 1, trueStuckCount: 1, falsePositiveCount: 0 },
    silent_timeout: { totalCount: 1, trueStuckCount: 0, falsePositiveCount: 1 },
  };
  const second = await bootWatchdog({ root: first.root });
  expect((await getStats(second)).byReason).toMatchObject(good);
  await sendFeedback(second, falseAlarm("approval_prompt"));
  await second.stop();

  const third = await bootWatchdog({ root: first.root });
  expect((await getStats(third)).byReason).toMatchObject({ ...good, approval_prompt: { totalCount: 1, trueStuckCount: 0, falsePositiveCount: 1 } });
});

it("标准4：watchdog.status 的最近扫描时间跟着巡检走、阈值取自配置；巡检停了就报 running = false，扫描时间不再变", async () => {
  const rig = await bootWatchdog({ toml: "[limits]\nstall_minutes = 7\nsupervisor_interval_seconds = 1\n" });
  await vi.waitFor(async () => {
    expect(await getStatus(rig)).toMatchObject({ running: true, lastScanAt: iso(NOW), stallMinutes: 7 });
  }, SETTLE);
  expect((await getStatus(rig)).monitoredTerminalCount, "覆盖数不会超过现有的 2 个终端").toBeLessThanOrEqual(2);

  const later = NOW + 5 * MIN;
  rig.scene.clock.nowMs = later;
  await vi.waitFor(async () => { expect(await getStatus(rig)).toMatchObject({ running: true, lastScanAt: iso(later) }); }, SETTLE);

  rig.server.workGroupService.close();
  rig.scene.clock.nowMs = later + 5 * MIN;
  await rig.scene.setStatus("t1", { state: "idle", app: "claude-code" });
  expect(await getStatus(rig)).toMatchObject({ running: false, lastScanAt: iso(later), stallMinutes: 7 });
});

it("标准6：三个接口只认交办人凭证——角色凭证、单个 AI 的凭证 403，没带凭证 401，被拒的回报不进台账", async () => {
  const rig = await bootWatchdog();
  const calls = [["status", {}], ["feedback", stuck("quota_prompt")], ["stats", {}]] as const;
  const callers = [["角色", issueRoleToken(rig.server), 403], ["单个 AI", issueHookToken(rig.server), 403], ["没带凭证", null, 401]] as const;
  for (const [name, input] of calls) {
    for (const [who, token, status] of callers) {
      expect((await callWatchdog(rig.server, name, input, token)).status, `${who}调 watchdog.${name}`).toBe(status);
    }
  }
  expect((await getStatus(rig)).stallMinutes, "交办人自己调得通").toBeGreaterThan(0);
  expect((await getStats(rig)).totalCount).toBe(0);
});
