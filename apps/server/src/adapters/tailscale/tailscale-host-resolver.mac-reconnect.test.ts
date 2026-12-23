import { afterEach, expect, it } from "vitest";
import {
  KNOWN_HOST_URL, MINUTE_MS, SECOND_MS, SERVE_CONFIGURED, SETTLE_MS, TAILSCALE_IPV4,
  changeTunnelAndWaitUntilSeen, cleanUpPlatformResolvers, startPlatformResolver, type PlatformHarness,
} from "./tailscale-host-resolver-platform-test-fixture.ts";
import {
  KNOWN_HOST, RENAMED_HOST, answerRunning, answerWith, backendStateOutcome, type StatusAnswer,
} from "./tailscale-host-resolver-test-fixture.ts";

// macOS：网卡上没有 Tailscale 地址只说明眼下不通，不是 Tailscale 给的确定答复，所以机器名一直留着；
// 地址回来稳满 60 秒再查一次，以那次的答复为准。

afterEach(cleanUpPlatformResolvers);

interface Reconnected {
  readonly harness: PlatformHarness;
  readonly backAt: number;
  readonly callsBefore: number;
}

/** 认出机器名、给得出配对地址以后，地址断 10 分钟，再以同一个地址回来；`answer` 是回来以后命令行的答复。 */
async function dropAndReconnect(answer: StatusAnswer): Promise<Reconnected> {
  const harness = await startPlatformResolver({ platform: "darwin", tunnelAddresses: [TAILSCALE_IPV4], serve: SERVE_CONFIGURED });
  expect(harness.hosts(), "前提：启动时已认出").toEqual([KNOWN_HOST]);
  expect(harness.pairingUrl(), "前提：启动时就给得出配对地址").toBe(KNOWN_HOST_URL);
  await harness.advanceTo(5 * MINUTE_MS);
  await changeTunnelAndWaitUntilSeen(harness, []);
  await harness.advanceTo(15 * MINUTE_MS);
  harness.probe.answerNextWith(answer);
  const callsBefore = harness.probe.calls.length;
  const backAt = await changeTunnelAndWaitUntilSeen(harness, [TAILSCALE_IPV4]);
  return { harness, backAt, callsBefore };
}

it("标准2：Mac 上地址断了又回来——机器名一刻都没丢，手机不用等那 60 秒；稳满 60 秒才查一轮", async () => {
  const harness = await startPlatformResolver({ platform: "darwin", tunnelAddresses: [TAILSCALE_IPV4] });
  const { probe, elapsedMs, advanceTo } = harness;
  expect(harness.hosts(), "前提：启动时已认出").toEqual([KNOWN_HOST]);
  const callsBefore = probe.calls.length;
  const lostAt: number[] = [];
  const watchSeconds = async (seconds: number): Promise<void> => {
    for (let second = 0; second < seconds; second += 1) {
      await advanceTo(elapsedMs() + SECOND_MS);
      if (!harness.resolver.getAllowedHosts().has(KNOWN_HOST)) lostAt.push(elapsedMs());
    }
  };

  harness.network.setTunnelAddresses([]);
  await watchSeconds(5 * 60);
  expect(harness.resolver.getHostStatus()).toEqual({ status: "unavailable", reason: "not_running" });
  const backAt = await changeTunnelAndWaitUntilSeen(harness, [TAILSCALE_IPV4]);
  await watchSeconds(59);
  expect(probe.calls.slice(callsBefore), "回来稳到第 59 秒时").toEqual([]);
  await watchSeconds(1);
  expect(probe.calls.slice(callsBefore), "回来稳满 60 秒时").toEqual([
    { command: "status", atMs: backAt + SETTLE_MS }, { command: "serve", atMs: backAt + SETTLE_MS },
  ]);
  expect(lostAt, "机器名不被认的时刻（ms）").toEqual([]);
  expect(harness.resolver.getHostStatus()).toEqual({ status: "ready" });
});

it("标准2：Mac 上没有地址时配对地址给「没有」，地址一回来就给回原来的，不等 60 秒也不调命令行", async () => {
  const harness = await startPlatformResolver({ platform: "darwin", tunnelAddresses: [TAILSCALE_IPV4], serve: SERVE_CONFIGURED });
  expect(harness.pairingUrl(), "前提：启动时就给得出配对地址").toBe(KNOWN_HOST_URL);
  const callsBefore = harness.probe.calls.length;
  await changeTunnelAndWaitUntilSeen(harness, []);
  expect(harness.pairingUrl(), "地址没了").toBeNull();
  await harness.advanceTo(harness.elapsedMs() + 5 * MINUTE_MS);
  expect(harness.pairingUrl(), "地址没了 5 分钟").toBeNull();
  await changeTunnelAndWaitUntilSeen(harness, [TAILSCALE_IPV4]);
  expect(harness.pairingUrl(), "地址刚回来").toBe(KNOWN_HOST_URL);
  await harness.advanceTo(harness.elapsedMs() + SECOND_MS);
  expect(harness.probe.calls.length - callsBefore).toBe(0);
});

const AFTER_RECONNECT = [
  { what: "没登录", answer: answerWith(backendStateOutcome("NeedsLogin")), hosts: [], cached: false },
  { what: "没在运行", answer: answerWith(backendStateOutcome("Stopped")), hosts: [], cached: false },
  { what: "没装", answer: answerWith({ ok: false, kind: "not_installed" }), hosts: [], cached: false },
  { what: "换了机器名", answer: answerRunning(RENAMED_HOST), hosts: [RENAMED_HOST], cached: true },
] as const;

for (const { what, answer, hosts, cached } of AFTER_RECONNECT) {
  it(`标准2：Mac 上地址回来稳满 60 秒那次查到${what}——在那之前照旧认旧名，那一刻起以这次答复为准`, async () => {
    const { harness, backAt, callsBefore } = await dropAndReconnect(answer);
    await harness.advanceTo(backAt + SETTLE_MS - SECOND_MS);
    expect(harness.hosts(), "第 59 秒").toEqual([KNOWN_HOST]);
    expect(harness.probe.calls.length - callsBefore, "第 59 秒").toBe(0);
    await harness.advanceTo(backAt + SETTLE_MS);
    expect(harness.hosts(), "满 60 秒").toEqual(hosts);
    expect(harness.hasCacheFile(), "存下来的机器名").toBe(cached);
  });
}
