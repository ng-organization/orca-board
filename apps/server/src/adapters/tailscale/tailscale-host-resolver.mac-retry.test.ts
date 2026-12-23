import type { TailscaleCommandOutcome, TailscaleHostStatus, TailscaleHostUnavailableReason } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import {
  HOUR_MS, MINUTE_MS, OTHER_TAILSCALE_IPV4, SECOND_MS, SETTLE_MS, TAILSCALE_IPV4,
  changeTunnelAndWaitUntilSeen, cleanUpPlatformResolvers, startPlatformResolver,
} from "./tailscale-host-resolver-platform-test-fixture.ts";
import {
  COMMAND_FAILED, KNOWN_HOST, MISSING_DNS_NAME_OUTCOME, TRANSIENT_FAILURES, advanceToNextStatusCall, answerRunning, answerWith,
  backendStateOutcome, driveFailureStreak,
} from "./tailscale-host-resolver-test-fixture.ts";

// macOS：调用失败以后不再 3 秒就重试，至少隔 60 秒、并且地址还在才再调；#818 的保留宽限照旧（>= 5 次且 > 120 秒才撤销）。

const unavailable = (reason: TailscaleHostUnavailableReason): TailscaleHostStatus => ({ status: "unavailable", reason });

/** 命令行正常返回、但没给出机器名的几种答复：确定的答复，当场生效。 */
const NO_NAME_ANSWERS: ReadonlyArray<{
  readonly label: string; readonly outcome: TailscaleCommandOutcome; readonly hostStatus: TailscaleHostStatus;
}> = [
  { label: "没登录", outcome: backendStateOutcome("NeedsLogin"), hostStatus: unavailable("not_running") },
  { label: "没在运行", outcome: backendStateOutcome("Stopped"), hostStatus: unavailable("not_running") },
  { label: "没有机器名", outcome: MISSING_DNS_NAME_OUTCOME, hostStatus: unavailable("missing_dns_name") },
  { label: "没装", outcome: { ok: false, kind: "not_installed" }, hostStatus: unavailable("not_installed") },
];

const MIN_FAILURES_TO_REVOKE = 5;
const MIN_MS_TO_REVOKE = 2 * MINUTE_MS;

afterEach(cleanUpPlatformResolvers);

for (const failure of TRANSIENT_FAILURES) {
  it(`标准5：Mac 上存着机器名、启动后第一轮就 ${failure.label}——机器名照旧保留，每次重试至少隔 60 秒，恢复后认回 ready`, async () => {
    const { resolver, probe, hosts } = await startPlatformResolver({
      platform: "darwin", tunnelAddresses: [TAILSCALE_IPV4], cachedHost: KNOWN_HOST, status: failure.answer,
    });
    if (probe.statusCallCount() === 0) await advanceToNextStatusCall(probe);
    expect(probe.statusCallCount(), "前提：已经失败 1 次").toBe(1);
    expect(hosts(), "失败 1 次后").toEqual([KNOWN_HOST]);

    const firstRetry = await advanceToNextStatusCall(probe);
    expect(firstRetry, "第 1 次失败到重试的间隔（ms）").toBeGreaterThanOrEqual(SETTLE_MS);
    expect(Number.isFinite(firstRetry), "地址还在，总要重试").toBe(true);
    expect(hosts(), "失败 2 次后").toEqual([KNOWN_HOST]);

    probe.answerNextWith(answerRunning(KNOWN_HOST));
    expect(await advanceToNextStatusCall(probe), "第 2 次失败到重试的间隔（ms）").toBeGreaterThanOrEqual(SETTLE_MS);
    expect(hosts()).toEqual([KNOWN_HOST]);
    expect(resolver.getHostStatus()).toEqual({ status: "ready" });
  });
}

it("标准5：Mac 上没有存下来的机器名、启动时马上调的那次就失败——也至少隔 60 秒才重试，重试成功就认出", async () => {
  const { probe, hosts } = await startPlatformResolver({ platform: "darwin", tunnelAddresses: [TAILSCALE_IPV4], status: COMMAND_FAILED });
  expect(probe.statusCallCount(), "前提：启动时已失败 1 次").toBe(1);
  probe.answerNextWith(answerRunning(KNOWN_HOST));
  const retry = await advanceToNextStatusCall(probe);
  expect(retry, "失败到重试的间隔（ms）").toBeGreaterThanOrEqual(SETTLE_MS);
  expect(hosts()).toEqual([KNOWN_HOST]);
});

it("标准5：Mac 上连续失败——没同时满「5 次」和「距上次成功 120 秒」就一直保留机器名，都满了才撤销，其间每次重试至少隔 60 秒", async () => {
  const { resolver, probe, network, hosts } = await startPlatformResolver({ platform: "darwin", tunnelAddresses: [TAILSCALE_IPV4] });
  expect(hosts(), "前提：启动时已认出").toEqual([KNOWN_HOST]);
  network.setTunnelAddresses([OTHER_TAILSCALE_IPV4]);
  const snapshots = await driveFailureStreak({
    resolver, probe, failure: COMMAND_FAILED, minFailures: MIN_FAILURES_TO_REVOKE, minMsSinceSuccess: MIN_MS_TO_REVOKE,
  });

  const gaps = snapshots.slice(1).map((s, index) => s.msSinceLastSuccess - (snapshots[index]?.msSinceLastSuccess ?? 0));
  expect(gaps.filter((gap) => gap < SETTLE_MS), `重试间隔（ms）：${JSON.stringify(gaps)}`).toEqual([]);
  const withinGrace = snapshots.filter((s) => s.failureIndex < MIN_FAILURES_TO_REVOKE || s.msSinceLastSuccess <= MIN_MS_TO_REVOKE);
  expect(withinGrace.length, "前提：至少连着失败 4 次").toBeGreaterThanOrEqual(MIN_FAILURES_TO_REVOKE - 1);
  expect(withinGrace.filter((s) => s.hosts.length === 0), "宽限没满就撤销的").toEqual([]);
  expect(hosts(), "两项都满以后").toEqual([]);
  expect(resolver.getHostStatus()).toEqual({ status: "unavailable", reason: "command_failed" });
});

it("标准5：Mac 上失败以后地址没了——机器名照旧认，1 小时里不再重试；地址回来稳满 60 秒才再调", async () => {
  const harness = await startPlatformResolver({
    platform: "darwin", tunnelAddresses: [TAILSCALE_IPV4], cachedHost: KNOWN_HOST, status: COMMAND_FAILED,
  });
  const { resolver, probe, hosts } = harness;
  if (probe.statusCallCount() === 0) await advanceToNextStatusCall(probe);
  expect(probe.statusCallCount(), "前提：已经失败 1 次").toBe(1);
  await changeTunnelAndWaitUntilSeen(harness, []);
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  expect(probe.statusCallCount(), "地址没了以后不重试").toBe(1);
  expect(resolver.getHostStatus()).toEqual({ status: "unavailable", reason: "not_running" });
  expect(hosts()).toEqual([KNOWN_HOST]);

  const backAt = await changeTunnelAndWaitUntilSeen(harness, [TAILSCALE_IPV4]);
  await harness.advanceTo(backAt + SETTLE_MS - SECOND_MS);
  expect(probe.statusCallCount(), "回来还没稳满 60 秒").toBe(1);
  await harness.advanceTo(backAt + SETTLE_MS);
  expect(probe.statusCallCount(), "回来稳满 60 秒").toBe(2);
});

for (const { label, outcome, hostStatus } of NO_NAME_ANSWERS) {
  it(`标准3：Mac 上地址还在、命令行却明确答复 ${label}——当场不认旧名、存的也删；之后至少隔 60 秒再查，查到就重新认出`, async () => {
    const { resolver, probe, hosts, hasCacheFile } = await startPlatformResolver({
      platform: "darwin", tunnelAddresses: [TAILSCALE_IPV4], cachedHost: KNOWN_HOST, status: answerWith(outcome),
    });
    if (probe.statusCallCount() === 0) await advanceToNextStatusCall(probe);
    expect(hosts()).toEqual([]);
    expect(hasCacheFile(), "存下来的机器名").toBe(false);
    expect(resolver.getHostStatus()).toEqual(hostStatus);

    probe.answerNextWith(answerRunning(KNOWN_HOST));
    expect(await advanceToNextStatusCall(probe), "到下一次再查的间隔（ms）").toBeGreaterThanOrEqual(SETTLE_MS);
    expect(hosts()).toEqual([KNOWN_HOST]);
  });
}

it("标准3：Mac 上命令行答复没登录以后地址没了——1 小时里不再查", async () => {
  const harness = await startPlatformResolver({
    platform: "darwin", tunnelAddresses: [TAILSCALE_IPV4], status: answerWith(backendStateOutcome("NeedsLogin")),
  });
  expect(harness.probe.statusCallCount(), "前提：启动时已答复 1 次").toBe(1);
  await changeTunnelAndWaitUntilSeen(harness, []);
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  expect(harness.probe.statusCallCount()).toBe(1);
});
