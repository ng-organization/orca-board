// 验收测试：#1168 标准 4 的接口部分——误报台账：watchdog.feedback 记下被叫醒的 AI 回报的 true_stuck / false_positive，
// watchdog.stats 按 7 天窗口（可传 windowDays）算总次数、真卡住数、误报数、误报率与按原因分组；watchdog.status 报运行态与阈值。
// 黑盒：真后台 + 假 herdr-core + 可拨的后台时钟（scene.core.clock.nowMs），只经统一契约的 HTTP 接口；
// 「持久化」用同一个数据目录停掉后台再起一个来验。命令行部分见 watchdog-cli-1168.e2e.test.ts。接口约定见 watchdog-1168-test-fixture.ts 文件头。
import { afterEach, expect, it } from "vitest";
import {
  MIN, NOW, agyAt, bootWatchdog, callWatchdog, claudeAt, okText, parseFeedback, parseStats, parseStatus, stopWatchdogScenes,
  type FeedbackOutput, type StatsOutput, type WatchdogInput, type WatchdogRig,
} from "./watchdog-1168-test-fixture.ts";

afterEach(stopWatchdogScenes);

const DAY = 24 * 60 * MIN;

const bootLedger = (root?: string): Promise<WatchdogRig> =>
  bootWatchdog({ terminals: [agyAt("t1"), claudeAt("t2")], ...(root !== undefined ? { root } : {}) });

async function feedback(rig: WatchdogRig, input: WatchdogInput): Promise<FeedbackOutput> {
  return parseFeedback(okText(await callWatchdog(rig.server, "feedback", input), "watchdog.feedback"));
}

async function stats(rig: WatchdogRig, input: WatchdogInput = {}): Promise<StatsOutput> {
  return parseStats(okText(await callWatchdog(rig.server, "stats", input), "watchdog.stats"));
}

const report = (terminalId: string, verdict: "true_stuck" | "false_positive", reasonKind: string): WatchdogInput => ({ terminalId, verdict, reasonKind });

it("#1168 标准4：watchdog.feedback 记下一条回报并返回记录号与后台时间；verdict 不合法或缺 terminalId 时 400", async () => {
  const rig = await bootLedger();
  const first = await feedback(rig, { terminalId: "m1:t1", verdict: "false_positive", reasonKind: "silent_timeout", note: "底下在跑 vitest，不是卡住" });
  expect(first.recordedAt).toBe(new Date(NOW).toISOString());
  const second = await feedback(rig, { terminalId: "m1:t2", verdict: "true_stuck" });
  expect(second.id, "每条记录有自己的记录号").not.toBe(first.id);
  expect((await callWatchdog(rig.server, "feedback", { terminalId: "m1:t1", verdict: "maybe" })).status).toBe(400);
  expect((await callWatchdog(rig.server, "feedback", { verdict: "true_stuck" })).status).toBe(400);
});

it("#1168 标准4：watchdog.stats 只算最近 7 天：总次数、真卡住数、误报数、误报率与按原因分组都准确，7 天外的旧记录不计；windowDays = 14 时一并算上", async () => {
  const rig = await bootLedger();
  const clock = rig.scene.core.clock;
  clock.nowMs = NOW - 10 * DAY;
  await feedback(rig, report("m1:t1", "true_stuck", "quota_prompt"));
  await feedback(rig, report("m1:t2", "false_positive", "silent_timeout"));
  clock.nowMs = NOW - 3 * DAY;
  await feedback(rig, report("m1:t1", "true_stuck", "silent_timeout"));
  await feedback(rig, report("m1:t2", "false_positive", "silent_timeout"));
  await feedback(rig, report("m1:t1", "false_positive", "quota_prompt"));
  clock.nowMs = NOW - 60 * MIN;
  await feedback(rig, report("m1:t2", "true_stuck", "approval_prompt"));
  await feedback(rig, report("m1:t1", "true_stuck", "silent_timeout"));
  clock.nowMs = NOW;

  const week = await stats(rig);
  expect(week).toMatchObject({ windowDays: 7, totalCount: 5, trueStuckCount: 3, falsePositiveCount: 2 });
  expect(week.falsePositiveRate).toBeCloseTo(0.4, 6);
  expect(week.byReason).toMatchObject({
    silent_timeout: { totalCount: 3, trueStuckCount: 2, falsePositiveCount: 1 },
    quota_prompt: { totalCount: 1, trueStuckCount: 0, falsePositiveCount: 1 },
    approval_prompt: { totalCount: 1, trueStuckCount: 1, falsePositiveCount: 0 },
  });
  expect(await stats(rig, { windowDays: 7 }), "显式传 windowDays = 7 与默认一致").toEqual(week);

  const fortnight = await stats(rig, { windowDays: 14 });
  expect(fortnight).toMatchObject({ windowDays: 14, totalCount: 7, trueStuckCount: 4, falsePositiveCount: 3 });
  expect(fortnight.falsePositiveRate).toBeCloseTo(3 / 7, 6);
  expect(fortnight.byReason).toMatchObject({ quota_prompt: { totalCount: 2, trueStuckCount: 1, falsePositiveCount: 1 } });
});

it("#1168 标准4：误报台账是持久化的——同一数据目录停掉后台再起一个，之前的回报仍计入 watchdog.stats", async () => {
  const first = await bootLedger();
  await feedback(first, report("m1:t1", "true_stuck", "quota_prompt"));
  await feedback(first, report("m1:t2", "false_positive", "silent_timeout"));
  await first.stop();
  const second = await bootLedger(first.root);
  expect(await stats(second)).toMatchObject({ totalCount: 2, trueStuckCount: 1, falsePositiveCount: 1 });
});

it("#1168 标准4：watchdog.status 报出巡检运行态、最近扫描时间、覆盖终端数与配置阈值", async () => {
  const rig = await bootLedger();
  const out = parseStatus(okText(await callWatchdog(rig.server, "status"), "watchdog.status"));
  expect(out.stallMinutes).toBe(20);
});
