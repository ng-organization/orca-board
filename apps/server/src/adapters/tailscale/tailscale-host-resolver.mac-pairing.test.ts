import type { TailscaleCommandOutcome } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import {
  HOUR_MS, KNOWN_HOST_URL, MINUTE_MS, OTHER_TAILSCALE_IPV4, SECOND_MS, SERVE_CONFIGURED, SETTLE_MS, TAILSCALE_IPV4,
  changeTunnelAndWaitUntilSeen, cleanUpPlatformResolvers, startPlatformResolver, type PlatformHarness,
} from "./tailscale-host-resolver-platform-test-fixture.ts";
import { KNOWN_HOST, runningStatusOutcome } from "./tailscale-host-resolver-test-fixture.ts";

// macOS：平时不调命令行，所以刚配好 `tailscale serve` 时手上的结果是旧的；有人来取配对地址、又给不出，才在后台补查一轮。

afterEach(cleanUpPlatformResolvers);

/** 启动时（第 0 秒）查过一轮，认出了机器名，但还没配 `tailscale serve`，所以给不出配对地址。 */
async function startWithoutServe(): Promise<PlatformHarness> {
  const harness = await startPlatformResolver({ platform: "darwin", tunnelAddresses: [TAILSCALE_IPV4] });
  expect(harness.hosts(), "前提：启动时已认出").toEqual([KNOWN_HOST]);
  expect(harness.probe.calls, "前提：启动时查过一轮").toHaveLength(2);
  return harness;
}

const settleBackgroundWork = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(0); };

it("标准6：Mac 上给不出配对地址——上次结果才 59 秒时来取不补查；61 秒时来取，这次照旧返回没有，后台补查一轮，再取就是新的", async () => {
  const { probe, pairingUrl, advanceTo, hosts } = await startWithoutServe();
  probe.answerServeWith(SERVE_CONFIGURED);
  await advanceTo(59 * SECOND_MS);
  expect(pairingUrl()).toBeNull();
  await settleBackgroundWork();
  expect(probe.calls, "上次结果才 59 秒").toHaveLength(2);

  await advanceTo(61 * SECOND_MS);
  expect(probe.calls, "没人来取就不查").toHaveLength(2);
  expect(pairingUrl(), "这一次照旧没有").toBeNull();
  await settleBackgroundWork();
  expect(probe.calls.slice(2)).toEqual([{ command: "status", atMs: 61 * SECOND_MS }, { command: "serve", atMs: 61 * SECOND_MS }]);
  expect(pairingUrl(), "补查完再取").toBe(KNOWN_HOST_URL);
  expect(hosts()).toEqual([KNOWN_HOST]);
});

it("标准6：Mac 上同时来几个取配对地址的、补查途中又来几个——总共只补查一轮", async () => {
  const { probe, pairingUrl, advanceTo } = await startWithoutServe();
  probe.answerServeWith(SERVE_CONFIGURED);
  const pending: Array<(outcome: TailscaleCommandOutcome) => void> = [];
  try {
    await advanceTo(2 * MINUTE_MS);
    expect(probe.countOf("status") - 1, "没人来取就不查").toBe(0);
    probe.answerNextWith(() => new Promise((resolvePromise) => { pending.push(resolvePromise); }));
    expect([pairingUrl(), pairingUrl(), pairingUrl()]).toEqual([null, null, null]);
    await vi.advanceTimersByTimeAsync(SECOND_MS);
    expect([pairingUrl(), pairingUrl()], "补查还没回来").toEqual([null, null]);
    await settleBackgroundWork();
    expect(probe.countOf("status") - 1, "补查的 status").toBe(1);
  } finally {
    for (const answer of pending) answer(runningStatusOutcome(KNOWN_HOST));
  }
  await settleBackgroundWork();
  expect(probe.countOf("status") - 1).toBe(1);
  expect(probe.countOf("serve") - 1).toBe(1);
  expect(pairingUrl()).toBe(KNOWN_HOST_URL);
});

it("标准6：Mac 上补查完还是给不出——60 秒内再来取不查，又过了 60 秒再来取才补查下一轮", async () => {
  const { probe, pairingUrl, advanceTo } = await startWithoutServe();
  await advanceTo(2 * MINUTE_MS);
  expect(pairingUrl()).toBeNull();
  await settleBackgroundWork();
  expect(probe.countOf("status"), "补查第一轮").toBe(2);
  await advanceTo(2 * MINUTE_MS + 59 * SECOND_MS);
  expect(pairingUrl()).toBeNull();
  await settleBackgroundWork();
  expect(probe.countOf("status"), "补查完才 59 秒").toBe(2);
  await advanceTo(2 * MINUTE_MS + 61 * SECOND_MS);
  expect(pairingUrl()).toBeNull();
  await settleBackgroundWork();
  expect(probe.countOf("status"), "补查完 61 秒").toBe(3);
});

it("标准6：Mac 上手上给得出配对地址——1 小时里每分钟来取一次都直接给，不补查，命令行仍最多再调 1 轮", async () => {
  const { probe, pairingUrl } = await startPlatformResolver({
    platform: "darwin", tunnelAddresses: [TAILSCALE_IPV4], serve: SERVE_CONFIGURED,
  });
  expect(pairingUrl(), "前提：启动时就给得出").toBe(KNOWN_HOST_URL);
  const statusBefore = probe.countOf("status");
  const answers = new Set<string | null>();
  for (let elapsed = 0; elapsed < HOUR_MS; elapsed += MINUTE_MS) {
    await vi.advanceTimersByTimeAsync(MINUTE_MS);
    answers.add(pairingUrl());
  }
  await settleBackgroundWork();
  expect([...answers]).toEqual([KNOWN_HOST_URL]);
  expect(probe.countOf("status") - statusBefore).toBeLessThanOrEqual(1);
});

it("标准6：Mac 上没有 Tailscale 地址时来取配对地址——返回没有，不补查", async () => {
  const harness = await startWithoutServe();
  await changeTunnelAndWaitUntilSeen(harness, []);
  const callsBefore = harness.probe.calls.length;
  await vi.advanceTimersByTimeAsync(10 * MINUTE_MS);
  expect(harness.pairingUrl()).toBeNull();
  await settleBackgroundWork();
  expect(harness.probe.calls.length - callsBefore).toBe(0);
});

it("标准6：Mac 上地址刚换、还没稳满 60 秒时来取配对地址——不补查，等稳满 60 秒那一轮", async () => {
  const harness = await startWithoutServe();
  const { probe, pairingUrl, advanceTo } = harness;
  await advanceTo(10 * MINUTE_MS);
  const callsBefore = probe.calls.length;
  const seenAt = await changeTunnelAndWaitUntilSeen(harness, [OTHER_TAILSCALE_IPV4]);
  for (const waited of [0, 10 * SECOND_MS, SETTLE_MS - SECOND_MS]) {
    await advanceTo(seenAt + waited);
    expect(pairingUrl()).toBeNull();
    await settleBackgroundWork();
    expect(probe.calls.length - callsBefore, `看到新地址 ${String(waited)} 毫秒后来取`).toBe(0);
  }
  await advanceTo(seenAt + SETTLE_MS);
  expect(probe.calls.length - callsBefore, "稳满 60 秒那一轮").toBe(2);
});

it("标准6：Mac 上凭存下来的机器名启动、还没查过第一轮时来取配对地址——不补查，等满 60 秒那一轮", async () => {
  const { probe, pairingUrl, advanceTo } = await startPlatformResolver({
    platform: "darwin", tunnelAddresses: [TAILSCALE_IPV4], cachedHost: KNOWN_HOST, serve: SERVE_CONFIGURED,
  });
  expect(pairingUrl(), "还没查过 serve").toBeNull();
  await advanceTo(SETTLE_MS - SECOND_MS);
  expect(pairingUrl()).toBeNull();
  await settleBackgroundWork();
  expect(probe.calls, "第 59 秒").toEqual([]);
  await advanceTo(SETTLE_MS);
  expect(probe.calls, "满 60 秒那一轮").toHaveLength(2);
  expect(pairingUrl()).toBe(KNOWN_HOST_URL);
});
