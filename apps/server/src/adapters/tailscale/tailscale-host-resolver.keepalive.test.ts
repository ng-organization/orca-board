import { afterEach, expect, it, vi } from "vitest";
import { createTailscaleHostResolver, type TailscaleHostResolver } from "./tailscale-host-resolver.ts";
import {
  COMMAND_FAILED, KNOWN_HOST, TRANSIENT_FAILURES, advanceToNextStatusCall, answerRunning, countWarnings, createRecordingLogger,
  createScriptedStatusProbe, driveFailureStreak, logsAreRedacted, type FailureSnapshot, type RecordingLogger,
  type ScriptedStatusProbe,
} from "./tailscale-host-resolver-test-fixture.ts";

// #818 acceptance AC1 / AC2: once a ts.net name is known, transient probe failures keep it (with quick backoff
// retries) and only a long streak (default >= 5 failures AND > 120s since the last success) revokes it.

const REFRESH_SECONDS = 30;
const REFRESH_MS = REFRESH_SECONDS * 1000;
const DEFAULT_MIN_FAILURES = 5;
const DEFAULT_MIN_MS_SINCE_SUCCESS = 120_000;

interface Harness {
  readonly resolver: TailscaleHostResolver;
  readonly probe: ScriptedStatusProbe;
  readonly logger: RecordingLogger;
}

const started: TailscaleHostResolver[] = [];

afterEach(async () => {
  while (started.length > 0) await started.pop()?.stop();
  vi.useRealTimers();
});

async function startRecognized(refreshSeconds = REFRESH_SECONDS): Promise<Harness> {
  vi.useFakeTimers();
  const logger = createRecordingLogger();
  const probe = createScriptedStatusProbe(answerRunning(KNOWN_HOST));
  const resolver = createTailscaleHostResolver({
    platform: "linux", refreshSeconds, initialSettleGraceMs: 0, logger, runStatusProbe: probe.runStatusProbe,
  });
  started.push(resolver);
  await resolver.start();
  await vi.advanceTimersByTimeAsync(0);
  return { resolver, probe, logger };
}

const hostsOf = (resolver: TailscaleHostResolver): readonly string[] => [...resolver.getAllowedHosts()];

for (const failure of TRANSIENT_FAILURES) {
  it(`AC1：认出域名后偶发 ${failure.label} 连续 1 次、2 次都仍保留该域名，记抹除域名的 warn，且每次重试间隔都短于 refreshSeconds`, async () => {
    const { resolver, probe, logger } = await startRecognized();
    expect(hostsOf(resolver), "前提：已认出域名").toEqual([KNOWN_HOST]);
    const warningsBefore = countWarnings(logger);

    probe.answerNextWith(failure.answer);
    expect(await advanceToNextStatusCall(probe), "第 1 次失败出现在常规刷新点").toBeLessThanOrEqual(REFRESH_MS);
    expect(hostsOf(resolver), "偶发失败 1 次后").toEqual([KNOWN_HOST]);
    expect(countWarnings(logger), "偶发失败照常记 warn").toBeGreaterThan(warningsBefore);

    const retryAfterFirst = await advanceToNextStatusCall(probe);
    expect(retryAfterFirst, "第 1 次失败后的下次复查间隔（ms）").toBeLessThan(REFRESH_MS);
    expect(hostsOf(resolver), "偶发失败 2 次后").toEqual([KNOWN_HOST]);

    probe.answerNextWith(answerRunning(KNOWN_HOST));
    const retryAfterSecond = await advanceToNextStatusCall(probe);
    expect(retryAfterSecond, "第 2 次失败后的下次复查间隔（ms）").toBeLessThan(REFRESH_MS);
    expect(hostsOf(resolver), "恢复成功后").toEqual([KNOWN_HOST]);
    expect(resolver.getHostStatus()).toEqual({ status: "ready" });
    expect(logger.entries.filter((entry) => entry.level === "warn").every((entry) => entry.event.startsWith("tailscale_"))).toBe(true);
    expect(logsAreRedacted(logger), JSON.stringify(logger.entries)).toBe(true);
  });
}

it("AC1：恢复成功后退避重置——回到常规 refreshSeconds 节奏，再次偶发失败时重试间隔从头开始、域名仍保留", async () => {
  const { resolver, probe } = await startRecognized();

  probe.answerNextWith(COMMAND_FAILED);
  await advanceToNextStatusCall(probe);
  const firstEpisode = [await advanceToNextStatusCall(probe), await advanceToNextStatusCall(probe)];
  probe.answerNextWith(answerRunning(KNOWN_HOST));
  const recoveryDelay = await advanceToNextStatusCall(probe);
  expect(recoveryDelay, "第 3 次失败后的复查间隔（ms）").toBeLessThan(REFRESH_MS);
  expect(hostsOf(resolver)).toEqual([KNOWN_HOST]);

  probe.answerNextWith(COMMAND_FAILED);
  const regularDelay = await advanceToNextStatusCall(probe);
  expect(regularDelay, "恢复后下一次探活回到常规 refreshSeconds 间隔（ms）").toBeGreaterThanOrEqual(REFRESH_MS * 0.9);
  expect(regularDelay, "恢复后下一次探活回到常规 refreshSeconds 间隔（ms）").toBeLessThanOrEqual(REFRESH_MS);
  expect(hostsOf(resolver), "恢复后再次偶发失败 1 次").toEqual([KNOWN_HOST]);
  const firstRetryAgain = await advanceToNextStatusCall(probe);
  expect(hostsOf(resolver), "恢复后再次偶发失败 2 次").toEqual([KNOWN_HOST]);
  expect(firstRetryAgain, `第一轮重试间隔 ${JSON.stringify(firstEpisode)}`).toBeLessThan(REFRESH_MS);
  expect(firstRetryAgain, "第二轮首个重试间隔不长于第一轮首个重试间隔的 1.5 倍").toBeLessThanOrEqual((firstEpisode[0] ?? 0) * 1.5);
});

function describeSnapshots(snapshots: readonly FailureSnapshot[]): string {
  return JSON.stringify(snapshots.map((s) => [s.failureIndex, s.msSinceLastSuccess, s.hosts.length]));
}

const mustStillKeep = (s: FailureSnapshot): boolean =>
  s.failureIndex < DEFAULT_MIN_FAILURES || s.msSinceLastSuccess < DEFAULT_MIN_MS_SINCE_SUCCESS;

const STREAK_CASES = [
  { refreshSeconds: 30, what: "次数先到、时长后到（refreshSeconds=30）" },
  { refreshSeconds: 300, what: "时长先到、次数后到（refreshSeconds=300，第 1 次失败时已距上次成功 300 秒）" },
] as const;

for (const streak of STREAK_CASES) {
  it(`AC2：${streak.what}——连续偶发失败未同时满足「>= 5 次」与「距上次成功 > 120 秒」时一直保留；两者同时满足时撤销且状态为 unavailable`, async () => {
    const { resolver, probe } = await startRecognized(streak.refreshSeconds);
    expect(hostsOf(resolver)).toEqual([KNOWN_HOST]);

    const snapshots = await driveFailureStreak({
      resolver, probe, failure: COMMAND_FAILED,
      minFailures: DEFAULT_MIN_FAILURES, minMsSinceSuccess: DEFAULT_MIN_MS_SINCE_SUCCESS,
    });
    const detail = describeSnapshots(snapshots);
    expect(snapshots.filter(mustStillKeep).filter((s) => s.hosts.length === 0), `未达宽限就被撤销：${detail}`).toEqual([]);
    const last = snapshots.at(-1);
    expect(last !== undefined && !mustStillKeep(last), `探活应持续重试直到同时达到两项宽限：${detail}`).toBe(true);
    expect(last?.hosts, `同时达到两项宽限的那次失败后应撤销：${detail}`).toEqual([]);
    expect(last?.hostStatus.status).toBe("unavailable");
    expect(resolver.getAllowedHosts().size).toBe(0);
  });
}
