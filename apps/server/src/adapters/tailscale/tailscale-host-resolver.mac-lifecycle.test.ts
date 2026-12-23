import type { TailscaleCommandOutcome } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import {
  HOUR_MS, MINUTE_MS, REFRESH_SECONDS, SECOND_MS, SETTLE_MS, TAILSCALE_IPV4,
  changeTunnelAndWaitUntilSeen, cleanUpPlatformResolvers, startPlatformResolver,
} from "./tailscale-host-resolver-platform-test-fixture.ts";
import {
  KNOWN_HOST, RENAMED_HOST, answerRunning, createRecordingLogger, createScriptedStatusProbe,
} from "./tailscale-host-resolver-test-fixture.ts";
import { createTailscaleHostResolver, type TailscaleHostResolverOptions } from "./tailscale-host-resolver.ts";

// macOS：每小时那一轮、地址回来还没查时报什么、读网卡出错、停机。

afterEach(cleanUpPlatformResolvers);

it("标准1：Mac 上地址没变——59 分钟时没查，满 60 分钟查一轮；电脑改了名，从这一轮起认新名字、不认旧名字", async () => {
  const { probe, hosts, advanceTo } = await startPlatformResolver({ platform: "darwin", tunnelAddresses: [TAILSCALE_IPV4] });
  expect(hosts(), "前提：启动时已认出").toEqual([KNOWN_HOST]);
  probe.answerNextWith(answerRunning(RENAMED_HOST));
  await advanceTo(59 * MINUTE_MS);
  expect(probe.calls, "59 分钟时只有启动那一轮").toHaveLength(2);
  expect(hosts()).toEqual([KNOWN_HOST]);

  await advanceTo(HOUR_MS);
  expect(probe.calls.slice(2)).toEqual([{ command: "status", atMs: HOUR_MS }, { command: "serve", atMs: HOUR_MS }]);
  expect(hosts()).toEqual([RENAMED_HOST]);
});

for (const { what, tunnelAddresses, cachedHost } of [
  { what: "启动时认出过机器名、后来断了", tunnelAddresses: [TAILSCALE_IPV4], cachedHost: undefined },
  { what: "启动时没有地址、只有存下来的机器名", tunnelAddresses: [], cachedHost: KNOWN_HOST },
]) {
  it(`标准2：Mac 上${what}——地址一回来、还没查，状态就报 ready`, async () => {
    const harness = await startPlatformResolver({
      platform: "darwin", tunnelAddresses, ...(cachedHost !== undefined ? { cachedHost } : {}),
    });
    await changeTunnelAndWaitUntilSeen(harness, []);
    expect(harness.resolver.getHostStatus(), "前提：断着").toEqual({ status: "unavailable", reason: "not_running" });
    const callsBefore = harness.probe.calls.length;
    await changeTunnelAndWaitUntilSeen(harness, [TAILSCALE_IPV4]);
    expect(harness.resolver.getHostStatus()).toEqual({ status: "ready" });
    expect(harness.probe.calls.length - callsBefore, "这时还没查").toBe(0);
  });
}

it("Mac 上没有存下来的机器名、地址刚出现还没查——状态报 pending，不冒充 ready", async () => {
  const harness = await startPlatformResolver({ platform: "darwin", tunnelAddresses: [] });
  await changeTunnelAndWaitUntilSeen(harness, [TAILSCALE_IPV4]);
  expect(harness.resolver.getHostStatus()).toEqual({ status: "pending" });
});

it("Mac 上读网卡出错——当成没变化：机器名、状态照旧，不调命令行；连着出错只记一次日志，好了再坏才再记", async () => {
  vi.useFakeTimers();
  const logger = createRecordingLogger();
  const probe = createScriptedStatusProbe(answerRunning(KNOWN_HOST));
  const table: ReturnType<NonNullable<TailscaleHostResolverOptions["readNetworkInterfaces"]>> = {
    utun4: [{ address: TAILSCALE_IPV4, family: "IPv4", netmask: "255.255.255.255", cidr: null, mac: "00:00:00:00:00:00", internal: false }],
  };
  let broken = false;
  const resolver = createTailscaleHostResolver({
    platform: "darwin", refreshSeconds: REFRESH_SECONDS, initialSettleGraceMs: 0, logger, runStatusProbe: probe.runStatusProbe,
    readNetworkInterfaces: () => {
      if (broken) throw new Error(`cannot read ${TAILSCALE_IPV4}`);
      return table;
    },
  });
  const countErrors = (): number => logger.entries.filter((entry) => entry.event === "tailscale_network_interfaces_error").length;
  try {
    await resolver.start();
    await vi.advanceTimersByTimeAsync(0);
    for (const expectedErrors of [1, 2]) {
      broken = true;
      await vi.advanceTimersByTimeAsync(5 * MINUTE_MS);
      expect(countErrors()).toBe(expectedErrors);
      expect([...resolver.getAllowedHosts()]).toEqual([KNOWN_HOST]);
      expect(resolver.getHostStatus()).toEqual({ status: "ready" });
      broken = false;
      await vi.advanceTimersByTimeAsync(5 * MINUTE_MS);
    }
    expect(probe.statusCallCount(), "只有启动那一次").toBe(1);
    expect(JSON.stringify(logger.entries), "日志里不带地址").not.toContain(TAILSCALE_IPV4);
  } finally {
    await resolver.stop();
  }
});

it("Mac 上停机——计时器清干净，之后不看网卡、不调命令行，来取配对地址也不补查", async () => {
  const { resolver, probe, network, pairingUrl } = await startPlatformResolver({ platform: "darwin", tunnelAddresses: [TAILSCALE_IPV4] });
  await vi.advanceTimersByTimeAsync(5 * MINUTE_MS);
  await resolver.stop();
  expect(vi.getTimerCount()).toBe(0);
  const before = { calls: probe.calls.length, reads: network.readCount() };
  expect(pairingUrl()).toBeNull();
  await vi.advanceTimersByTimeAsync(2 * HOUR_MS);
  expect({ calls: probe.calls.length, reads: network.readCount() }).toEqual(before);
});

it("Mac 上正在查的时候停机——中止那一轮，等它收尾，不再留计时器", async () => {
  vi.useFakeTimers();
  const signals: AbortSignal[] = [];
  const resolver = createTailscaleHostResolver({
    platform: "darwin", refreshSeconds: REFRESH_SECONDS, initialSettleGraceMs: 0, logger: createRecordingLogger(),
    readNetworkInterfaces: () => ({
      utun4: [{ address: TAILSCALE_IPV4, family: "IPv4", netmask: "255.255.255.255", cidr: null, mac: "00:00:00:00:00:00", internal: false }],
    }),
    runStatusProbe: ({ signal }) => new Promise<TailscaleCommandOutcome>((resolvePromise) => {
      signals.push(signal);
      signal.addEventListener("abort", () => { resolvePromise({ ok: false, kind: "failed", detail: "aborted" }); }, { once: true });
    }),
  });
  await resolver.start();
  await vi.advanceTimersByTimeAsync(SETTLE_MS - SECOND_MS);
  await resolver.stop();
  expect(signals.map((signal) => signal.aborted)).toEqual([true]);
  expect(vi.getTimerCount()).toBe(0);
});
