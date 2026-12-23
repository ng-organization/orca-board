import type { TailscaleCommandOutcome } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import {
  HOUR_MS, KNOWN_HOST_URL, MINUTE_MS, REFRESH_SECONDS, SECOND_MS, SERVE_CONFIGURED, SETTLE_MS, TAILSCALE_IPV4,
  changeTunnelAndWaitUntilSeen, cleanUpPlatformResolvers, startPlatformResolver,
} from "./tailscale-host-resolver-platform-test-fixture.ts";
import {
  COMMAND_FAILED, KNOWN_HOST, RENAMED_HOST, answerRunning, createRecordingLogger, createScriptedStatusProbe, type RecordingLogger,
} from "./tailscale-host-resolver-test-fixture.ts";
import { createTailscaleHostResolver, type TailscaleHostResolver, type TailscaleHostResolverOptions } from "./tailscale-host-resolver.ts";

// macOS：每小时那一轮、地址回来还没查时报什么、看网卡的间隔、读网卡出错、serve status 失败、停机。

/** 看网卡最多隔这么久，不跟着 refreshSeconds 变长。 */
const MAX_LOOK_INTERVAL_MS = 5 * SECOND_MS;
const directResolvers: TailscaleHostResolver[] = [];

afterEach(async () => {
  while (directResolvers.length > 0) await directResolvers.pop()?.stop();
  await cleanUpPlatformResolvers();
});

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

interface DirectOptions extends Pick<TailscaleHostResolverOptions, "runStatusProbe"> {
  readonly platform?: NodeJS.Platform;
  readonly refreshSeconds?: number;
  readonly hasAddress?: () => boolean;
}

/** 公共夹具不能改 refreshSeconds、也不能让读网卡出错，要用到这些的直接建。 */
async function startDirect(options: DirectOptions): Promise<{ readonly resolver: TailscaleHostResolver; readonly logger: RecordingLogger }> {
  vi.useFakeTimers();
  const logger = createRecordingLogger();
  const { hasAddress = () => true, platform = "darwin", refreshSeconds = REFRESH_SECONDS, ...rest } = options;
  const resolver = createTailscaleHostResolver({
    ...rest, platform, refreshSeconds, initialSettleGraceMs: 0, logger,
    readNetworkInterfaces: () => ({
      utun4: hasAddress()
        ? [{ address: TAILSCALE_IPV4, family: "IPv4", netmask: "255.255.255.255", cidr: null, mac: "00:00:00:00:00:00", internal: false }]
        : [],
    }),
  });
  directResolvers.push(resolver);
  await resolver.start();
  await vi.advanceTimersByTimeAsync(0);
  return { resolver, logger };
}

it("Mac 上读网卡出错——机器名、状态照旧，也不当成地址没了；连着出错只记一次日志，好了再坏才再记", async () => {
  const probe = createScriptedStatusProbe(answerRunning(KNOWN_HOST));
  let broken = false;
  const { resolver, logger } = await startDirect({
    runStatusProbe: probe.runStatusProbe,
    hasAddress: () => {
      if (broken) throw new Error(`cannot read ${TAILSCALE_IPV4}`);
      return true;
    },
  });
  for (const expectedErrors of [1, 2]) {
    broken = true;
    const callsBefore = probe.statusCallCount();
    await vi.advanceTimersByTimeAsync(5 * MINUTE_MS);
    expect(logger.entries.filter((entry) => entry.event === "tailscale_network_interfaces_error")).toHaveLength(expectedErrors);
    expect([...resolver.getAllowedHosts()]).toEqual([KNOWN_HOST]);
    expect(resolver.getHostStatus()).toEqual({ status: "ready" });
    expect(probe.statusCallCount() - callsBefore, "读不到网卡时调的命令行").toBe(0);
    broken = false;
    await vi.advanceTimersByTimeAsync(5 * MINUTE_MS);
  }
  expect(JSON.stringify(logger.entries), "日志里不带地址").not.toContain(TAILSCALE_IPV4);
});

it("标准5：Mac 上调用失败、等着重试时读不到网卡——不知道地址还在不在，不重试；读得到了，稳满 60 秒再调", async () => {
  const probe = createScriptedStatusProbe(COMMAND_FAILED);
  let broken = false;
  await startDirect({
    runStatusProbe: probe.runStatusProbe,
    hasAddress: () => {
      if (broken) throw new Error("cannot read interfaces");
      return true;
    },
  });
  expect(probe.statusCallCount(), "前提：启动时已失败 1 次").toBe(1);
  broken = true;
  await vi.advanceTimersByTimeAsync(10 * MINUTE_MS);
  expect(probe.statusCallCount(), "读不到网卡的 10 分钟里").toBe(1);
  broken = false;
  await vi.advanceTimersByTimeAsync(SETTLE_MS - SECOND_MS);
  expect(probe.statusCallCount(), "刚读得到，还没稳满 60 秒").toBe(1);
  await vi.advanceTimersByTimeAsync(6 * SECOND_MS);
  expect(probe.statusCallCount()).toBe(2);
});

it("标准3：Mac 上地址稳着的时候断 27 秒又回来——看得见，从回来重新数满 60 秒才调", async () => {
  const { probe, network, advanceTo } = await startPlatformResolver({ platform: "darwin", tunnelAddresses: [] });
  await advanceTo(90 * SECOND_MS);
  network.setTunnelAddresses([TAILSCALE_IPV4]);
  await advanceTo(121 * SECOND_MS);
  network.setTunnelAddresses([]);
  await advanceTo(148 * SECOND_MS);
  network.setTunnelAddresses([TAILSCALE_IPV4]);
  await advanceTo(148 * SECOND_MS + SETTLE_MS - SECOND_MS);
  expect(probe.calls, "回来第 59 秒").toEqual([]);
  await advanceTo(148 * SECOND_MS + SETTLE_MS + MAX_LOOK_INTERVAL_MS);
  expect(probe.countOf("status")).toBe(1);
});

it("标准3：Mac 上 refreshSeconds 配成 3600——断线 5 秒内就看得见，回来、睡醒都重新数满 60 秒才调", async () => {
  const probe = createScriptedStatusProbe(answerRunning(KNOWN_HOST));
  let connected = true;
  const { resolver } = await startDirect({ runStatusProbe: probe.runStatusProbe, refreshSeconds: 3600, hasAddress: () => connected });
  const expectOneRoundAfterSettling = async (what: string): Promise<void> => {
    const before = probe.statusCallCount();
    await vi.advanceTimersByTimeAsync(SETTLE_MS - SECOND_MS);
    expect(probe.statusCallCount() - before, `${what}第 59 秒`).toBe(0);
    await vi.advanceTimersByTimeAsync(SECOND_MS + MAX_LOOK_INTERVAL_MS);
    expect(probe.statusCallCount() - before, `${what}稳满 60 秒`).toBe(1);
  };

  await vi.advanceTimersByTimeAsync(3 * MINUTE_MS);
  connected = false;
  await vi.advanceTimersByTimeAsync(MAX_LOOK_INTERVAL_MS);
  expect(resolver.getHostStatus()).toMatchObject({ status: "unavailable" });
  await vi.advanceTimersByTimeAsync(50 * MINUTE_MS);
  connected = true;
  await expectOneRoundAfterSettling("回来");

  await vi.advanceTimersByTimeAsync(HOUR_MS - 10 * MINUTE_MS);
  vi.setSystemTime(Date.now() + 590 * SECOND_MS);
  await expectOneRoundAfterSettling("睡了 590 秒醒来");
});

it("标准5：Mac 上只有 serve status 失败——也算这一轮失败，机器名留着，隔 60 秒重试；恢复后配对地址就回来，再隔 1 小时才查", async () => {
  const { resolver, probe, hosts, pairingUrl, advanceTo } = await startPlatformResolver({
    platform: "darwin", tunnelAddresses: [TAILSCALE_IPV4], serve: SERVE_CONFIGURED,
  });
  probe.answerServeWith({ ok: false, kind: "failed", detail: "serve unavailable" });
  await advanceTo(HOUR_MS);
  expect(probe.countOf("serve"), "前提：每小时那轮的 serve status 失败了").toBe(2);
  expect(hosts()).toEqual([KNOWN_HOST]);
  expect(resolver.getHostStatus()).toEqual({ status: "ready" });

  probe.answerServeWith(SERVE_CONFIGURED);
  await advanceTo(HOUR_MS + SETTLE_MS - SECOND_MS);
  expect(probe.countOf("status"), "失败后第 59 秒").toBe(2);
  await advanceTo(HOUR_MS + SETTLE_MS);
  expect(probe.countOf("status"), "失败后满 60 秒").toBe(3);
  expect(pairingUrl()).toBe(KNOWN_HOST_URL);
  await advanceTo(2 * HOUR_MS);
  expect(probe.countOf("status"), "恢复后不再每 60 秒查").toBe(3);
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

for (const platform of ["darwin", "linux"] as const) {
  it(`${platform} 上正在查的时候停机——中止那一轮，等它收尾才算停好，不再留计时器`, async () => {
    const signals: AbortSignal[] = [];
    let finishRound = (): void => { throw new Error("还没开始查"); };
    const { resolver } = await startDirect({
      platform,
      runStatusProbe: ({ signal }) => new Promise<TailscaleCommandOutcome>((resolvePromise) => {
        signals.push(signal);
        finishRound = () => { resolvePromise({ ok: false, kind: "failed", detail: "aborted" }); };
      }),
    });
    await vi.advanceTimersByTimeAsync(SETTLE_MS - SECOND_MS);
    let stopped = false;
    const stopping = resolver.stop().then(() => { stopped = true; });
    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
    await vi.advanceTimersByTimeAsync(3 * SECOND_MS);
    expect(stopped, "收到中止，但那一轮还没退出").toBe(false);
    finishRound();
    await stopping;
    expect(vi.getTimerCount()).toBe(0);
  });
}
