import { afterEach, expect, it, vi } from "vitest";
import { createTailscaleHostResolver, type TailscaleHostResolver } from "../adapters/tailscale/tailscale-host-resolver.ts";
import {
  COMMAND_FAILED, KNOWN_HOST, RENAMED_HOST, TRANSIENT_FAILURES, advanceToNextStatusCall, answerRunning, answerWith,
  backendStateOutcome, createRecordingLogger, createScriptedStatusProbe, driveFailureStreak, type ScriptedStatusProbe,
} from "../adapters/tailscale/tailscale-host-resolver-test-fixture.ts";
import { createTailscaleHttpFixture, type TailscaleHttpFixture } from "../testing/http-app-tailscale-test-fixture.ts";

// #818 acceptance AC1 / AC2 / AC3 at the HTTP layer: the Host guard follows the resolver, so a known Tailscale
// name keeps getting 200 through transient probe failures, and 403 only after a long streak or a definitive change.

interface Wired {
  readonly fixture: TailscaleHttpFixture;
  readonly resolver: TailscaleHostResolver;
  readonly probe: ScriptedStatusProbe;
}

const teardowns: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (teardowns.length > 0) await teardowns.pop()?.();
  vi.useRealTimers();
});

async function startRecognizedApp(): Promise<Wired> {
  const probe = createScriptedStatusProbe(answerRunning(KNOWN_HOST));
  let resolverRef: TailscaleHostResolver | null = null;
  const fixture = await createTailscaleHttpFixture({
    getAllowedHosts: () => resolverRef?.getAllowedHosts() ?? new Set<string>(),
    getTailscaleHostStatus: () => resolverRef?.getHostStatus() ?? { status: "pending" },
  });
  teardowns.push(() => fixture.close());
  vi.useFakeTimers();
  const resolver = createTailscaleHostResolver({
    platform: "linux", refreshSeconds: 30, initialSettleGraceMs: 0, logger: createRecordingLogger(), runStatusProbe: probe.runStatusProbe,
  });
  resolverRef = resolver;
  teardowns.push(async () => {
    await resolver.stop();
    vi.useRealTimers();
  });
  await resolver.start();
  await vi.advanceTimersByTimeAsync(0);
  return { fixture, resolver, probe };
}

for (const failure of TRANSIENT_FAILURES) {
  it(`AC1：认出域名后偶发 ${failure.label} 1 次、2 次，以该域名作 Host 访问 / 与 /api/agents 仍回 200`, async () => {
    const { fixture, probe } = await startRecognizedApp();
    expect(await fixture.shellAndApiStatus(KNOWN_HOST), "前提：已认出域名").toBe("200/200");

    probe.answerNextWith(failure.answer);
    await advanceToNextStatusCall(probe);
    expect(await fixture.shellAndApiStatus(KNOWN_HOST), "偶发失败 1 次后").toBe("200/200");
    await advanceToNextStatusCall(probe);
    expect(await fixture.shellAndApiStatus(KNOWN_HOST), "偶发失败 2 次后").toBe("200/200");
  });
}

it("AC2：连续偶发失败未达宽限时仍回 200；同时达到「>= 5 次」与「距上次成功 > 120 秒」后撤销，以该域名作 Host 访问回 403", async () => {
  const { fixture, resolver, probe } = await startRecognizedApp();
  expect(await fixture.shellAndApiStatus(KNOWN_HOST), "前提：已认出域名").toBe("200/200");
  probe.answerNextWith(COMMAND_FAILED);
  await advanceToNextStatusCall(probe);
  expect(await fixture.shellAndApiStatus(KNOWN_HOST), "未达宽限（偶发失败 1 次）").toBe("200/200");

  const snapshots = await driveFailureStreak({ resolver, probe, failure: COMMAND_FAILED, minFailures: 5, minMsSinceSuccess: 120_000 });
  expect(snapshots.length).toBeGreaterThanOrEqual(5);
  expect(resolver.getHostStatus().status).toBe("unavailable");
  expect(await fixture.shellAndApiStatus(KNOWN_HOST)).toBe("403/403");
});

const DEFINITIVE_DOWN = [
  { label: "not_installed", outcome: { ok: false, kind: "not_installed" } },
  { label: "not_running（NeedsLogin）", outcome: backendStateOutcome("NeedsLogin") },
  { label: "not_running（Stopped）", outcome: backendStateOutcome("Stopped") },
] as const;

for (const change of DEFINITIVE_DOWN) {
  it(`AC3：认出域名后收到 ${change.label}，下一个请求以该域名作 Host 立即回 403`, async () => {
    const { fixture, probe } = await startRecognizedApp();
    expect(await fixture.shellAndApiStatus(KNOWN_HOST), "前提：已认出域名").toBe("200/200");

    probe.answerNextWith(answerWith(change.outcome));
    await advanceToNextStatusCall(probe);
    expect(await fixture.shellAndApiStatus(KNOWN_HOST)).toBe("403/403");
  });
}

it("AC3：认出域名后收到 Running 且新 DNSName，立即切到新域名（200），旧域名回 403；保活期内改名同样立即生效", async () => {
  const { fixture, probe } = await startRecognizedApp();
  expect(await fixture.shellAndApiStatus(KNOWN_HOST), "前提：已认出域名").toBe("200/200");

  probe.answerNextWith(answerRunning(RENAMED_HOST));
  await advanceToNextStatusCall(probe);
  expect(`${await fixture.shellAndApiStatus(RENAMED_HOST)} ${await fixture.shellAndApiStatus(KNOWN_HOST)}`, "新名 / 旧名").toBe("200/200 403/403");

  probe.answerNextWith(COMMAND_FAILED);
  await advanceToNextStatusCall(probe);
  expect(await fixture.shellAndApiStatus(RENAMED_HOST), "偶发失败 1 次后仍认新名").toBe("200/200");
  probe.answerNextWith(answerRunning(KNOWN_HOST));
  await advanceToNextStatusCall(probe);
  expect(`${await fixture.shellAndApiStatus(KNOWN_HOST)} ${await fixture.shellAndApiStatus(RENAMED_HOST)}`, "保活期内又改回 m1").toBe("200/200 403/403");
});
