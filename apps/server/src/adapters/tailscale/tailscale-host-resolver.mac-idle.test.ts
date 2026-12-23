import { afterEach, expect, it, vi } from "vitest";
import {
  HOUR_MS, INSIDE_RANGE_ADDRESSES, LOOKALIKE_ADDRESSES, MINUTE_MS, TAILSCALE_IPV4, TAILSCALE_IPV6,
  changeTunnelAndWaitUntilSeen, cleanUpPlatformResolvers, startPlatformResolver, type Installation,
} from "./tailscale-host-resolver-platform-test-fixture.ts";
import { KNOWN_HOST } from "./tailscale-host-resolver-test-fixture.ts";

// macOS：`tailscale status` 会动 VPN 配置，所以地址没变、或者根本没有 Tailscale 地址时，后台不调命令行。

afterEach(cleanUpPlatformResolvers);

for (const addresses of [[TAILSCALE_IPV4, TAILSCALE_IPV6], [TAILSCALE_IPV6]]) {
  const what = addresses.length === 1 ? "只有 IPv6 地址" : "IPv4、IPv6 地址都有";
  it(`标准1：Mac 上${what}且一直没变，启动时认出机器名以后过 1 小时，命令行最多再调 1 轮，机器名一直在`, async () => {
    const { resolver, probe, hosts } = await startPlatformResolver({ platform: "darwin", tunnelAddresses: addresses });
    expect(hosts(), "前提：启动时已认出").toEqual([KNOWN_HOST]);
    const before = { status: probe.countOf("status"), serve: probe.countOf("serve") };

    await vi.advanceTimersByTimeAsync(HOUR_MS);
    expect(probe.countOf("status") - before.status, "1 小时里多调的 status").toBeLessThanOrEqual(1);
    expect(probe.countOf("serve") - before.serve, "1 小时里多调的 serve status").toBeLessThanOrEqual(1);
    expect(hosts()).toEqual([KNOWN_HOST]);
    expect(resolver.getHostStatus()).toEqual({ status: "ready" });
  });
}

it("标准1：Mac 上 Tailscale 地址没变、只有别的网卡每 5 分钟变一次，1 小时里命令行仍最多再调 1 轮", async () => {
  const { probe, network, hosts } = await startPlatformResolver({ platform: "darwin", tunnelAddresses: [TAILSCALE_IPV4] });
  expect(hosts(), "前提：启动时已认出").toEqual([KNOWN_HOST]);
  const before = probe.countOf("status");

  for (let change = 1; change <= 12; change += 1) {
    network.setWifiHostNumber(10 + change);
    await vi.advanceTimersByTimeAsync(5 * MINUTE_MS);
  }
  expect(probe.countOf("status") - before).toBeLessThanOrEqual(1);
  expect(hosts()).toEqual([KNOWN_HOST]);
});

const NO_ADDRESS_CASES: ReadonlyArray<{ readonly installation: Installation; readonly what: string; readonly reason: "not_running" | "not_installed" }> = [
  { installation: "in_path", what: "PATH 里有 tailscale", reason: "not_running" },
  { installation: "explicit_path", what: "配置的 tailscale 路径存在", reason: "not_running" },
  { installation: "missing_in_path", what: "PATH 和 App 里都没有 tailscale", reason: "not_installed" },
  { installation: "missing_explicit_path", what: "配置的 tailscale 路径不存在", reason: "not_installed" },
];

for (const { installation, what, reason } of NO_ADDRESS_CASES) {
  it(`标准2：Mac 上没有 Tailscale 地址、${what}——1 小时里一次命令行都不调，状态报 ${reason}`, async () => {
    const { resolver, probe, hosts } = await startPlatformResolver({ platform: "darwin", tunnelAddresses: [], installation });
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    expect(probe.calls).toEqual([]);
    expect(resolver.getHostStatus()).toEqual({ status: "unavailable", reason });
    expect(hosts()).toEqual([]);
  });
}

for (const [index, address] of LOOKALIKE_ADDRESSES.entries()) {
  it(`标准2：Mac 上只有像 Tailscale 但不在公布地址段里的地址（第 ${String(index + 1)} 种）——当作没有，不调命令行`, async () => {
    const { resolver, probe } = await startPlatformResolver({ platform: "darwin", tunnelAddresses: [address] });
    await vi.advanceTimersByTimeAsync(5 * MINUTE_MS);
    expect(probe.calls).toEqual([]);
    expect(resolver.getHostStatus()).toEqual({ status: "unavailable", reason: "not_running" });
  });
}

for (const [index, address] of INSIDE_RANGE_ADDRESSES.entries()) {
  it(`标准2：Mac 上地址落在公布地址段的边上（第 ${String(index + 1)} 种）算有 Tailscale 地址——认得出机器名，之后 5 分钟不再连着调`, async () => {
    const { probe, hosts } = await startPlatformResolver({ platform: "darwin", tunnelAddresses: [address] });
    expect(hosts()).toEqual([KNOWN_HOST]);
    await vi.advanceTimersByTimeAsync(5 * MINUTE_MS);
    expect(probe.countOf("status")).toBeLessThanOrEqual(2);
  });
}

for (const { installation, what, reason } of NO_ADDRESS_CASES) {
  it(`标准2：Mac 上起后台时没有 Tailscale 地址、${what}，但存着机器名——报 ${reason}，机器名照旧认、存的也留着，1 小时里不调命令行`, async () => {
    const { resolver, probe, hosts, hasCacheFile } = await startPlatformResolver({
      platform: "darwin", tunnelAddresses: [], cachedHost: KNOWN_HOST, installation,
    });
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    expect(probe.calls).toEqual([]);
    expect(resolver.getHostStatus()).toEqual({ status: "unavailable", reason });
    expect(hosts()).toEqual([KNOWN_HOST]);
    expect(hasCacheFile(), "存下来的机器名").toBe(true);
  });
}

it("标准2：Mac 上认出机器名以后 Tailscale 地址消失——状态报「没在运行」，机器名照旧认、存的也留着，之后 1 小时不调命令行", async () => {
  const harness = await startPlatformResolver({ platform: "darwin", tunnelAddresses: [TAILSCALE_IPV4] });
  const { resolver, probe, hosts, hasCacheFile } = harness;
  expect(hosts(), "前提：启动时已认出").toEqual([KNOWN_HOST]);
  const callsBefore = probe.calls.length;

  await changeTunnelAndWaitUntilSeen(harness, []);
  expect(resolver.getHostStatus()).toEqual({ status: "unavailable", reason: "not_running" });
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  expect(probe.calls.length - callsBefore, "地址消失以后调的命令行").toBe(0);
  expect(resolver.getHostStatus()).toEqual({ status: "unavailable", reason: "not_running" });
  expect(hosts()).toEqual([KNOWN_HOST]);
  expect(hasCacheFile(), "存下来的机器名").toBe(true);
});
