import { afterEach, expect, it, vi } from "vitest";
import {
  HOUR_MS, KNOWN_HOST_URL, MINUTE_MS, REFRESH_SECONDS, SECOND_MS, SERVE_CONFIGURED, SETTLE_MS, TAILSCALE_IPV4,
  cleanUpPlatformResolvers, startPlatformResolver, type PlatformHarness,
} from "./tailscale-host-resolver-platform-test-fixture.ts";
import { COMMAND_FAILED, KNOWN_HOST } from "./tailscale-host-resolver-test-fixture.ts";

// macOS：电脑睡着时后台也停着，醒来那一刻隧道往往正在恢复。醒来后要重新数满 60 秒才调命令行，机器名照旧留着。

afterEach(cleanUpPlatformResolvers);

/** 系统时间往前跳，计时器还剩多久不变：跟电脑睡着、或者机器忙得晚醒了一会儿一样。 */
const jumpClock = (ms: number): void => { vi.setSystemTime(Date.now() + ms); };

/** 睡 2 小时醒来，走到后台头一次看网卡；返回那一刻。 */
async function sleepTwoHours(harness: PlatformHarness, onWake?: () => void): Promise<number> {
  const { network, elapsedMs } = harness;
  jumpClock(2 * HOUR_MS);
  const readsBefore = network.readCount();
  onWake?.();
  const deadline = elapsedMs() + REFRESH_SECONDS * SECOND_MS;
  while (network.readCount() === readsBefore && elapsedMs() < deadline) await vi.advanceTimersByTimeAsync(SECOND_MS);
  return elapsedMs();
}

async function expectOneRoundAfterWaking(harness: PlatformHarness, seenAt: number, callsBefore: number): Promise<void> {
  const { probe, hosts, advanceTo } = harness;
  await advanceTo(seenAt + SETTLE_MS - SECOND_MS);
  expect(probe.calls.slice(callsBefore), "醒来第 59 秒").toEqual([]);
  expect(hosts(), "机器名照旧留着").toEqual([KNOWN_HOST]);
  await advanceTo(seenAt + SETTLE_MS);
  expect(probe.calls.slice(callsBefore).map((call) => [call.command, call.atMs])).toContainEqual(["status", seenAt + SETTLE_MS]);
  expect(probe.calls.slice(callsBefore).filter((call) => call.command === "status"), "满 60 秒只调一轮").toHaveLength(1);
  expect(hosts()).toEqual([KNOWN_HOST]);
}

it("Mac 上睡了 2 小时醒来、每小时那轮早到点了——59 秒内一次不调，满 60 秒调一轮，之后回到每小时一轮", async () => {
  const harness = await startPlatformResolver({ platform: "darwin", tunnelAddresses: [TAILSCALE_IPV4], serve: SERVE_CONFIGURED });
  await harness.advanceTo(10 * MINUTE_MS + 7 * SECOND_MS);
  const callsBefore = harness.probe.calls.length;
  const seenAt = await sleepTwoHours(harness);
  expect(harness.resolver.getHostStatus()).toEqual({ status: "ready" });
  expect(harness.pairingUrl(), "配对地址照旧给").toBe(KNOWN_HOST_URL);
  await expectOneRoundAfterWaking(harness, seenAt, callsBefore);

  const statusCalls = harness.probe.countOf("status");
  await vi.advanceTimersByTimeAsync(59 * MINUTE_MS);
  expect(harness.probe.countOf("status") - statusCalls).toBe(0);
  await vi.advanceTimersByTimeAsync(MINUTE_MS);
  expect(harness.probe.countOf("status") - statusCalls).toBe(1);
});

it("Mac 上调用失败、等着重试时睡了 2 小时——醒来重试也往后让，满 60 秒才调", async () => {
  const harness = await startPlatformResolver({
    platform: "darwin", tunnelAddresses: [TAILSCALE_IPV4], cachedHost: KNOWN_HOST, status: COMMAND_FAILED,
  });
  await harness.advanceTo(SETTLE_MS + 7 * SECOND_MS);
  expect(harness.probe.countOf("status"), "前提：已经失败 1 次").toBe(1);
  const callsBefore = harness.probe.calls.length;
  await expectOneRoundAfterWaking(harness, await sleepTwoHours(harness), callsBefore);
});

it("Mac 上睡了 2 小时、一醒来就有人取配对地址，却给不出——不补查，等满 60 秒那一轮", async () => {
  const harness = await startPlatformResolver({ platform: "darwin", tunnelAddresses: [TAILSCALE_IPV4] });
  await harness.advanceTo(10 * MINUTE_MS + 7 * SECOND_MS);
  const callsBefore = harness.probe.calls.length;
  const seenAt = await sleepTwoHours(harness, () => { expect(harness.pairingUrl()).toBeNull(); });
  await harness.advanceTo(seenAt + 30 * SECOND_MS);
  expect(harness.pairingUrl()).toBeNull();
  await expectOneRoundAfterWaking(harness, seenAt, callsBefore);
});

it("Mac 上机器忙、看网卡晚了 5 秒——不算睡过，每小时那一轮照原来的时刻调", async () => {
  const harness = await startPlatformResolver({ platform: "darwin", tunnelAddresses: [TAILSCALE_IPV4] });
  await harness.advanceTo(HOUR_MS - 20 * SECOND_MS);
  const callsBefore = harness.probe.calls.length;
  jumpClock(5 * SECOND_MS);
  await harness.advanceTo(HOUR_MS + 5 * SECOND_MS);
  expect(harness.probe.calls.slice(callsBefore).map((call) => call.command)).toEqual(["status", "serve"]);
});

it("标准3：Mac 上系统时钟往回拨了 1 天——从发现那刻重新数满 60 秒查一轮，之后照旧每小时一轮，不会几小时不查", async () => {
  const { probe, hosts } = await startPlatformResolver({ platform: "darwin", tunnelAddresses: [TAILSCALE_IPV4] });
  await vi.advanceTimersByTimeAsync(10 * MINUTE_MS);
  jumpClock(-24 * HOUR_MS);
  await vi.advanceTimersByTimeAsync(SETTLE_MS - SECOND_MS);
  expect(probe.countOf("status"), "第 59 秒").toBe(1);
  await vi.advanceTimersByTimeAsync(6 * SECOND_MS);
  expect(probe.countOf("status"), "重新稳满 60 秒").toBe(2);
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  expect(probe.countOf("status"), "又过 1 小时").toBe(3);
  expect(hosts()).toEqual([KNOWN_HOST]);
});
