import type { TailscaleCommandOutcome, TailscaleHostStatus } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { createTailscaleHostResolver, type TailscaleHostResolver } from "./tailscale-host-resolver.ts";
import {
  COMMAND_FAILED, KNOWN_HOST, MISSING_DNS_NAME_OUTCOME, RENAMED_HOST, advanceToNextStatusCall, answerRunning, answerWith,
  backendStateOutcome, createRecordingLogger, createScriptedStatusProbe, runningStatusOutcome,
} from "./tailscale-host-resolver-test-fixture.ts";

// #818 acceptance AC3: definitive answers from `tailscale status --json` (not installed, not running, no DNS name,
// or a new DNSName) still take effect on the very probe that reports them, also while riding out transient failures.

const REFRESH_SECONDS = 30;

interface DefinitiveChange {
  readonly label: string;
  readonly outcome: TailscaleCommandOutcome;
  readonly hosts: readonly string[];
  readonly hostStatus: TailscaleHostStatus;
}

const DEFINITIVE_CHANGES: readonly DefinitiveChange[] = [
  { label: "not_installed", outcome: { ok: false, kind: "not_installed" }, hosts: [], hostStatus: { status: "unavailable", reason: "not_installed" } },
  { label: "not_running（NeedsLogin）", outcome: backendStateOutcome("NeedsLogin"), hosts: [], hostStatus: { status: "unavailable", reason: "not_running" } },
  { label: "not_running（Stopped）", outcome: backendStateOutcome("Stopped"), hosts: [], hostStatus: { status: "unavailable", reason: "not_running" } },
  { label: "not_running（NoState）", outcome: backendStateOutcome("NoState"), hosts: [], hostStatus: { status: "unavailable", reason: "not_running" } },
  { label: "missing_dns_name", outcome: MISSING_DNS_NAME_OUTCOME, hosts: [], hostStatus: { status: "unavailable", reason: "missing_dns_name" } },
  { label: "Running 且机器改名（新 DNSName）", outcome: runningStatusOutcome(RENAMED_HOST), hosts: [RENAMED_HOST], hostStatus: { status: "ready" } },
];

const started: TailscaleHostResolver[] = [];

afterEach(async () => {
  while (started.length > 0) await started.pop()?.stop();
  vi.useRealTimers();
});

for (const change of DEFINITIVE_CHANGES) {
  for (const duringKeepalive of [false, true]) {
    const when = duringKeepalive ? "（此前刚偶发失败 1 次、正处保活期）" : "";
    it(`AC3：已认出域名后${when}收到 ${change.label}，这一次探活就立即生效`, async () => {
      vi.useFakeTimers();
      const probe = createScriptedStatusProbe(answerRunning(KNOWN_HOST));
      const resolver = createTailscaleHostResolver({
        platform: "linux", refreshSeconds: REFRESH_SECONDS, initialSettleGraceMs: 0, logger: createRecordingLogger(), runStatusProbe: probe.runStatusProbe,
      });
      started.push(resolver);
      await resolver.start();
      await vi.advanceTimersByTimeAsync(0);
      expect([...resolver.getAllowedHosts()], "前提：已认出域名").toEqual([KNOWN_HOST]);

      let hostsBeforeChange: readonly string[] = [...resolver.getAllowedHosts()];
      if (duringKeepalive) {
        probe.answerNextWith(COMMAND_FAILED);
        await advanceToNextStatusCall(probe);
        hostsBeforeChange = [...resolver.getAllowedHosts()];
      }
      probe.answerNextWith(answerWith(change.outcome));
      const callsBefore = probe.statusCallCount();
      await advanceToNextStatusCall(probe);

      expect(hostsBeforeChange, "收到确定变化前仍保留旧域名").toEqual([KNOWN_HOST]);
      expect(probe.statusCallCount() - callsBefore, "只多探活了这一次").toBe(1);
      expect([...resolver.getAllowedHosts()]).toEqual(change.hosts);
      expect(resolver.getHostStatus()).toEqual(change.hostStatus);
    });
  }
}
