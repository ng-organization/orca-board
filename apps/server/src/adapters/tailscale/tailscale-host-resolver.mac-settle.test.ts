import { afterEach, expect, it, vi } from "vitest";
import {
  HOUR_MS, MINUTE_MS, OTHER_TAILSCALE_IPV4, SECOND_MS, SETTLE_MS, TAILSCALE_IPV4, TAILSCALE_IPV6,
  changeTunnelAndWaitUntilSeen, cleanUpPlatformResolvers, startPlatformResolver, type PlatformHarness,
} from "./tailscale-host-resolver-platform-test-fixture.ts";
import { KNOWN_HOST, RENAMED_HOST, answerRunning } from "./tailscale-host-resolver-test-fixture.ts";

// macOS：隧道刚起来、配置刚被系统动过的那一刻最容易撞坏，所以地址要连续 60 秒没再变才调一次命令行。
// 后台只能从它看网卡那一刻起算，所以下面的 60 秒都从「看到新地址」开始数。

afterEach(cleanUpPlatformResolvers);

/** 从 `seenAt` 起：第 59 秒还没调，第 60 秒正好调完一轮。 */
async function expectOneRoundAfterSettling(harness: PlatformHarness, seenAt: number, callsBefore: number): Promise<void> {
  const { probe, advanceTo } = harness;
  await advanceTo(seenAt + SETTLE_MS - SECOND_MS);
  expect(probe.calls.slice(callsBefore), "稳到第 59 秒时").toEqual([]);
  await advanceTo(seenAt + SETTLE_MS);
  expect(probe.calls.slice(callsBefore), "稳满 60 秒时").toEqual([
    { command: "status", atMs: seenAt + SETTLE_MS }, { command: "serve", atMs: seenAt + SETTLE_MS },
  ]);
}

for (const [what, address] of [["IPv4", TAILSCALE_IPV4], ["IPv6", TAILSCALE_IPV6]] as const) {
  it(`标准3：Mac 上 Tailscale 的 ${what} 地址刚出现——第 59 秒不调，稳满 60 秒调一轮并认出机器名，之后 1 小时最多再调 1 轮`, async () => {
    const harness = await startPlatformResolver({ platform: "darwin", tunnelAddresses: [] });
    await harness.advanceTo(5 * MINUTE_MS + 7 * SECOND_MS);
    const callsBefore = harness.probe.calls.length;
    const seenAt = await changeTunnelAndWaitUntilSeen(harness, [address]);
    await expectOneRoundAfterSettling(harness, seenAt, callsBefore);
    expect(harness.hosts()).toEqual([KNOWN_HOST]);
    expect(harness.resolver.getHostStatus()).toEqual({ status: "ready" });

    const statusCalls = harness.probe.countOf("status");
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    expect(harness.probe.countOf("status") - statusCalls).toBeLessThanOrEqual(1);
  });
}

it("标准3：Mac 上认出机器名以后地址换成另一个——稳满 60 秒才调一轮，换上新机器名", async () => {
  const harness = await startPlatformResolver({ platform: "darwin", tunnelAddresses: [TAILSCALE_IPV4] });
  expect(harness.hosts(), "前提：启动时已认出").toEqual([KNOWN_HOST]);
  await harness.advanceTo(10 * MINUTE_MS + 7 * SECOND_MS);
  harness.probe.answerNextWith(answerRunning(RENAMED_HOST));
  const callsBefore = harness.probe.calls.length;
  const seenAt = await changeTunnelAndWaitUntilSeen(harness, [OTHER_TAILSCALE_IPV4]);
  await expectOneRoundAfterSettling(harness, seenAt, callsBefore);
  expect(harness.hosts()).toEqual([RENAMED_HOST]);
});

it("标准3：Mac 上地址出现后 60 秒内又变了一次——从第二次变化重新数满 60 秒，总共只调一轮", async () => {
  const harness = await startPlatformResolver({ platform: "darwin", tunnelAddresses: [] });
  await harness.advanceTo(5 * MINUTE_MS);
  const callsBefore = harness.probe.calls.length;
  const firstSeenAt = await changeTunnelAndWaitUntilSeen(harness, [TAILSCALE_IPV4]);
  await harness.advanceTo(firstSeenAt + 20 * SECOND_MS);
  const secondSeenAt = await changeTunnelAndWaitUntilSeen(harness, [OTHER_TAILSCALE_IPV4]);
  expect(secondSeenAt - firstSeenAt, "前提：第二次变化落在 60 秒内").toBeLessThan(SETTLE_MS);
  await expectOneRoundAfterSettling(harness, secondSeenAt, callsBefore);
});

it("标准3：Mac 上地址出现后 60 秒内消失、又以同一个地址回来——从回来那次重新数满 60 秒才调", async () => {
  const harness = await startPlatformResolver({ platform: "darwin", tunnelAddresses: [] });
  await harness.advanceTo(5 * MINUTE_MS);
  const callsBefore = harness.probe.calls.length;
  const firstSeenAt = await changeTunnelAndWaitUntilSeen(harness, [TAILSCALE_IPV4]);
  const goneAt = await changeTunnelAndWaitUntilSeen(harness, []);
  expect(goneAt - firstSeenAt, "前提：消失落在 60 秒内").toBeLessThan(SETTLE_MS);
  const backAt = await changeTunnelAndWaitUntilSeen(harness, [TAILSCALE_IPV4]);
  await expectOneRoundAfterSettling(harness, backAt, callsBefore);
  expect(harness.hosts()).toEqual([KNOWN_HOST]);
});

it("标准4：Mac 上起后台时地址已在、有存下来的机器名——马上先用存的，第 59 秒不调，满 60 秒调一轮，换上新查到的名字", async () => {
  const harness = await startPlatformResolver({
    platform: "darwin", tunnelAddresses: [TAILSCALE_IPV4], cachedHost: KNOWN_HOST, status: answerRunning(RENAMED_HOST),
  });
  expect(harness.hosts(), "起来就能用存的名字").toEqual([KNOWN_HOST]);
  await harness.advanceTo(SETTLE_MS - SECOND_MS);
  expect(harness.hosts(), "等的这一分钟里一直用存的").toEqual([KNOWN_HOST]);
  await expectOneRoundAfterSettling(harness, 0, 0);
  expect(harness.hosts()).toEqual([RENAMED_HOST]);
  expect(harness.resolver.getHostStatus()).toEqual({ status: "ready" });
});

it("标准4：Mac 上起后台时地址已在、没有存下来的机器名——马上调一轮就认出，接着 59 秒内不再调", async () => {
  const harness = await startPlatformResolver({ platform: "darwin", tunnelAddresses: [TAILSCALE_IPV4] });
  const firstRound = [{ command: "status", atMs: 0 }, { command: "serve", atMs: 0 }];
  expect(harness.probe.calls, "起来那一刻").toEqual(firstRound);
  expect(harness.hosts()).toEqual([KNOWN_HOST]);
  await harness.advanceTo(SETTLE_MS - SECOND_MS);
  expect(harness.probe.calls, "第 59 秒").toEqual(firstRound);
});
