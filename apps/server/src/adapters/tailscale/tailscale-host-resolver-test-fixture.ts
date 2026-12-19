import type { TailscaleCommandOutcome, TailscaleHostStatus, TailscaleReadOnlyArgs } from "@orca-board/contract";
import { vi } from "vitest";
import type { TailscaleHostResolver } from "./tailscale-host-resolver.ts";

/** Fake MagicDNS names only; tests never touch a real tailnet. */
export const KNOWN_HOST = "m1.tailnet.example";
export const RENAMED_HOST = "m3.tailnet.example";
/** A `*.ts.net` style peer name built at runtime so the source never spells one out. */
const PEER_TS_DOMAIN = ["peer-a", "tail-9f9f", "ts", "net"].join(".");

const SENSITIVE_DETAIL = `${KNOWN_HOST}. (peer ${PEER_TS_DOMAIN})`;
const MAX_TIMER_JUMPS = 10_000;

interface RecordedLogEntry {
  readonly level: "info" | "warn";
  readonly event: string;
  readonly fields?: Readonly<Record<string, unknown>>;
}

export interface RecordingLogger {
  readonly entries: RecordedLogEntry[];
  readonly info: (event: string, fields?: Readonly<Record<string, unknown>>) => void;
  readonly warn: (event: string, fields?: Readonly<Record<string, unknown>>) => void;
}

export function createRecordingLogger(): RecordingLogger {
  const entries: RecordedLogEntry[] = [];
  return {
    entries,
    info(event, fields): void {
      entries.push({ level: "info", event, ...(fields !== undefined ? { fields } : {}) });
    },
    warn(event, fields): void {
      entries.push({ level: "warn", event, ...(fields !== undefined ? { fields } : {}) });
    },
  };
}

export function countWarnings(logger: RecordingLogger): number {
  return logger.entries.filter((entry) => entry.level === "warn").length;
}

/** True when no log entry mentions the fake tailnet or the fake `*.ts.net` peer. */
export function logsAreRedacted(logger: RecordingLogger): boolean {
  const text = JSON.stringify(logger.entries).toLowerCase();
  return !text.includes("tailnet.example") && !text.includes("tail-9f9f");
}

export function runningStatusOutcome(host: string): TailscaleCommandOutcome {
  return {
    ok: true,
    stdout: JSON.stringify({
      BackendState: "Running",
      MagicDNSSuffix: "tailnet.example",
      CurrentTailnet: { MagicDNSEnabled: true },
      CertDomains: [host],
      Self: { DNSName: `${host}.` },
    }),
  };
}

export function backendStateOutcome(state: string): TailscaleCommandOutcome {
  return { ok: true, stdout: JSON.stringify({ BackendState: state, Self: { DNSName: `${KNOWN_HOST}.` } }) };
}

export const MISSING_DNS_NAME_OUTCOME: TailscaleCommandOutcome = {
  ok: true,
  stdout: JSON.stringify({ BackendState: "Running", Self: {} }),
};

export type StatusAnswer = () => Promise<TailscaleCommandOutcome>;

export const answerRunning = (host: string): StatusAnswer => () => Promise.resolve(runningStatusOutcome(host));
export const answerWith = (outcome: TailscaleCommandOutcome): StatusAnswer => () => Promise.resolve(outcome);

export interface TransientFailure {
  readonly label: string;
  readonly answer: StatusAnswer;
}

export const COMMAND_FAILED: StatusAnswer = answerWith({ ok: false, kind: "failed", detail: `daemon busy for ${SENSITIVE_DETAIL}` });

/** The transient probe failures #818 must ride out: command_failed, exec_error, invalid_json, sync throw, async reject. */
export const TRANSIENT_FAILURES: readonly TransientFailure[] = [
  { label: "command_failed", answer: COMMAND_FAILED },
  { label: "exec_error (timeout)", answer: answerWith({ ok: false, kind: "exec_error", detail: `Command timed out for ${SENSITIVE_DETAIL}` }) },
  { label: "invalid_json", answer: answerWith({ ok: true, stdout: `Tailscale is still starting up (${SENSITIVE_DETAIL})` }) },
  { label: "sync throw", answer: (): Promise<TailscaleCommandOutcome> => { throw new Error(`sync throw for ${SENSITIVE_DETAIL}`); } },
  { label: "async reject", answer: () => Promise.reject(new Error(`async reject for ${SENSITIVE_DETAIL}`)) },
];

export interface ScriptedStatusProbe {
  readonly runStatusProbe: (options: { readonly args: TailscaleReadOnlyArgs }) => Promise<TailscaleCommandOutcome>;
  answerNextWith(answer: StatusAnswer): void;
  statusCallCount(): number;
}

/** A fake probe: `status --json` answers with whatever was set last; `serve status --json` always answers `{}`. */
export function createScriptedStatusProbe(initial: StatusAnswer): ScriptedStatusProbe {
  let answer = initial;
  let statusCalls = 0;
  return {
    runStatusProbe: ({ args }) => {
      if (args[0] === "serve") return Promise.resolve({ ok: true, stdout: "{}" });
      statusCalls += 1;
      return answer();
    },
    answerNextWith(next): void { answer = next; },
    statusCallCount: () => statusCalls,
  };
}

/**
 * Jumps the fake clock timer by timer until the next `status --json` call has run and been handled.
 * Returns how many ms passed since the previous call was handled, or Infinity if no call came within `maxMs`.
 */
export async function advanceToNextStatusCall(probe: ScriptedStatusProbe, maxMs = 15 * 60_000): Promise<number> {
  const before = probe.statusCallCount();
  const startedAt = Date.now();
  for (let jumps = 0; jumps < MAX_TIMER_JUMPS && probe.statusCallCount() === before && Date.now() - startedAt <= maxMs; jumps += 1) {
    await vi.advanceTimersToNextTimerAsync();
  }
  await vi.advanceTimersByTimeAsync(0);
  return probe.statusCallCount() === before ? Number.POSITIVE_INFINITY : Date.now() - startedAt;
}

export interface FailureSnapshot {
  readonly failureIndex: number;
  readonly msSinceLastSuccess: number;
  readonly hosts: readonly string[];
  readonly hostStatus: TailscaleHostStatus;
}

/**
 * Keeps every `status --json` failing (with `failure`) until both `minFailures` and `minMsSinceSuccess` are reached
 * (the success must have just been handled). Returns one snapshot per handled failure.
 */
export async function driveFailureStreak(params: {
  readonly resolver: TailscaleHostResolver;
  readonly probe: ScriptedStatusProbe;
  readonly failure: StatusAnswer;
  readonly minFailures: number;
  readonly minMsSinceSuccess: number;
}): Promise<readonly FailureSnapshot[]> {
  const { resolver, probe } = params;
  const lastSuccessAt = Date.now();
  probe.answerNextWith(params.failure);
  const snapshots: FailureSnapshot[] = [];
  while (snapshots.length < 200) {
    const delay = await advanceToNextStatusCall(probe);
    if (!Number.isFinite(delay)) break;
    const msSinceLastSuccess = Date.now() - lastSuccessAt;
    snapshots.push({
      failureIndex: snapshots.length + 1, msSinceLastSuccess,
      hosts: [...resolver.getAllowedHosts()], hostStatus: resolver.getHostStatus(),
    });
    if (snapshots.length >= params.minFailures && msSinceLastSuccess > params.minMsSinceSuccess) break;
  }
  return snapshots;
}
