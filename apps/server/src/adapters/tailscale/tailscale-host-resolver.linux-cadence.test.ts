import { afterEach, expect, it, vi } from "vitest";
import {
  MINUTE_MS, REFRESH_SECONDS, SECOND_MS, TAILSCALE_IPV4, cleanUpPlatformResolvers, startPlatformResolver,
} from "./tailscale-host-resolver-platform-test-fixture.ts";
import { COMMAND_FAILED, KNOWN_HOST, advanceToNextStatusCall, answerRunning } from "./tailscale-host-resolver-test-fixture.ts";

// Linux 的 `tailscale status` 不动隧道：Mac 那套「先看网卡、稳了才调」不能用到 Linux 上。

afterEach(cleanUpPlatformResolvers);

for (const [what, tunnelAddresses] of [["有 Tailscale 地址", [TAILSCALE_IPV4]], ["没有 Tailscale 地址", []]] as const) {
  it(`标准7：Linux 上网卡${what}——启动就调，照旧每 30 秒一轮；失败后 3 秒重试；来取配对地址不会多查`, async () => {
    const { probe, hosts, pairingUrl } = await startPlatformResolver({ platform: "linux", tunnelAddresses, cachedHost: KNOWN_HOST });
    await vi.advanceTimersByTimeAsync(5 * MINUTE_MS);
    const everyRefresh = [...Array(11).keys()].map((round) => round * REFRESH_SECONDS * SECOND_MS);
    expect(probe.calls.filter((call) => call.command === "status").map((call) => call.atMs)).toEqual(everyRefresh);
    expect(probe.calls.filter((call) => call.command === "serve").map((call) => call.atMs)).toEqual(everyRefresh);

    expect(pairingUrl()).toBeNull();
    await vi.advanceTimersByTimeAsync(SECOND_MS);
    expect(probe.countOf("status"), "来取配对地址以后").toBe(everyRefresh.length);

    probe.answerNextWith(COMMAND_FAILED);
    await advanceToNextStatusCall(probe);
    probe.answerNextWith(answerRunning(KNOWN_HOST));
    expect(await advanceToNextStatusCall(probe), "失败到重试的间隔（ms）").toBe(3 * SECOND_MS);
    expect(hosts()).toEqual([KNOWN_HOST]);
  });
}
