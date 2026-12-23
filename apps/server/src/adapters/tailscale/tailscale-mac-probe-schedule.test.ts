import { expect, it } from "vitest";
import { createMacProbeSchedule, type MacProbeSchedule } from "./tailscale-mac-probe-schedule.ts";

// 只测「什么时候该查」，时间直接给数，不用假时钟。从收到命令行答复到下一轮的各种情形，整条路的测试在 mac-* 几份里。

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;

/** 地址从 0 秒起就在，第一轮在 0 秒开始、2 秒时查完。 */
function afterFirstRound(recognized: boolean): MacProbeSchedule {
  const schedule = createMacProbeSchedule({ hasKnownName: false, lookIntervalMs: 5 * SECOND_MS });
  schedule.noteAddresses("a", 0);
  schedule.noteRoundStarted();
  schedule.noteRoundFinished(recognized, 2 * SECOND_MS);
  return schedule;
}

it("没有地址就没有下一轮，也不许补查", () => {
  const schedule = afterFirstRound(false);
  schedule.noteAddresses("", 10 * SECOND_MS);
  expect(schedule.nextRoundAtMs()).toBeNull();
  expect(schedule.mayRefreshOnDemand(10 * MINUTE_MS)).toBe(false);
});

it("间隔从上一轮查完算起：认出了隔 1 小时，没认出隔 60 秒", () => {
  expect(afterFirstRound(true).nextRoundAtMs()).toBe(2 * SECOND_MS + 60 * MINUTE_MS);
  expect(afterFirstRound(false).nextRoundAtMs()).toBe(2 * SECOND_MS + MINUTE_MS);
});

it("正在查的时候地址变了：这一轮没查完不排下一轮，查完以后按新地址稳满 60 秒、又跟上一轮隔满 60 秒来排", () => {
  const schedule = createMacProbeSchedule({ hasKnownName: false, lookIntervalMs: 5 * SECOND_MS });
  schedule.noteAddresses("a", 0);
  schedule.noteRoundStarted();
  schedule.noteAddresses("b", 5 * SECOND_MS);
  expect(schedule.nextRoundAtMs()).toBeNull();
  schedule.noteRoundFinished(true, 12 * SECOND_MS);
  expect(schedule.nextRoundAtMs()).toBe(12 * SECOND_MS + MINUTE_MS);
  expect(schedule.mayRefreshOnDemand(70 * SECOND_MS), "新地址还没查过").toBe(false);
});

for (const { lookIntervalMs, longestAwakeGapMs } of [
  { lookIntervalMs: 5 * SECOND_MS, longestAwakeGapMs: 15 * SECOND_MS },
  { lookIntervalMs: SECOND_MS, longestAwakeGapMs: 11 * SECOND_MS },
]) {
  it(`每 ${String(lookIntervalMs)} 毫秒看一次网卡：隔 ${String(longestAwakeGapMs)} 毫秒不算睡过，再久就算，重新数满 60 秒，也不许补查`, () => {
    const schedule = createMacProbeSchedule({ hasKnownName: false, lookIntervalMs });
    schedule.noteAddresses("a", 0);
    schedule.noteRoundStarted();
    schedule.noteRoundFinished(true, 0);
    schedule.noteAddresses("a", longestAwakeGapMs);
    expect(schedule.nextRoundAtMs()).toBe(60 * MINUTE_MS);

    const wokeAtMs = 2 * longestAwakeGapMs + 1;
    schedule.noteAddresses("a", wokeAtMs);
    expect(schedule.nextRoundAtMs()).toBe(wokeAtMs + MINUTE_MS);
    expect(schedule.mayRefreshOnDemand(wokeAtMs + MINUTE_MS)).toBe(false);
  });
}

it("读不到网卡：不排下一轮、不许补查，地址也不当成没了；很快又读到同一个地址就接着原来的排", () => {
  const schedule = afterFirstRound(false);
  schedule.noteLookFailed();
  expect(schedule.nextRoundAtMs()).toBeNull();
  expect(schedule.mayRefreshOnDemand(10 * MINUTE_MS)).toBe(false);
  expect(schedule.hasAddress()).toBe(true);
  schedule.noteAddresses("a", 10 * SECOND_MS);
  expect(schedule.nextRoundAtMs()).toBe(2 * SECOND_MS + MINUTE_MS);
});

it("启动时头一次就读不到网卡：后来读到的地址不算启动时就在，稳满 60 秒再查", () => {
  const schedule = createMacProbeSchedule({ hasKnownName: false, lookIntervalMs: 5 * SECOND_MS });
  schedule.noteLookFailed();
  schedule.noteAddresses("a", 5 * SECOND_MS);
  expect(schedule.nextRoundAtMs()).toBe(5 * SECOND_MS + MINUTE_MS);
});

it("时钟往回拨：重新数满 60 秒，上一轮的时刻也拉回来", () => {
  const schedule = createMacProbeSchedule({ hasKnownName: false, lookIntervalMs: 5 * SECOND_MS });
  schedule.noteAddresses("a", 60 * MINUTE_MS);
  schedule.noteRoundStarted();
  schedule.noteRoundFinished(true, 60 * MINUTE_MS);
  schedule.noteAddresses("a", 10 * MINUTE_MS);
  expect(schedule.nextRoundAtMs()).toBe(11 * MINUTE_MS);
});
