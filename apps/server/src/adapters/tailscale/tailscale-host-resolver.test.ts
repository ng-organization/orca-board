import type { TailscaleCommandOutcome, TailscaleReadOnlyArgs } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { createTailscaleHostResolver } from "./tailscale-host-resolver.ts";

interface LogEntry {
  readonly level: "info" | "warn";
  readonly event: string;
  readonly fields?: Readonly<Record<string, unknown>>;
}

function createRecordingLogger(): {
  readonly entries: LogEntry[];
  readonly info: (event: string, fields?: Readonly<Record<string, unknown>>) => void;
  readonly warn: (event: string, fields?: Readonly<Record<string, unknown>>) => void;
} {
  const entries: LogEntry[] = [];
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

function runningStatus(dnsName: string): TailscaleCommandOutcome {
  return {
    ok: true,
    stdout: JSON.stringify({
      BackendState: "Running",
      Self: { DNSName: dnsName },
    }),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

it("queries status --json on start, refreshes periodically, replaces renamed hosts, and drops host when logged out", async () => {
  vi.useFakeTimers();
  const logger = createRecordingLogger();
  const calls: TailscaleReadOnlyArgs[] = [];
  let nextOutcome: TailscaleCommandOutcome = { ok: false, kind: "not_installed" };

  const resolver = createTailscaleHostResolver({
    refreshSeconds: 1,
    initialSettleGraceMs: 0,
    logger,
    runStatusProbe: ({ args }) => {
      calls.push(args);
      return Promise.resolve(nextOutcome);
    },
  });

  await resolver.start();
  await vi.advanceTimersByTimeAsync(0);
  expect([...resolver.getAllowedHosts()]).toEqual([]);
  expect(logger.entries).toEqual([
    { level: "warn", event: "tailscale_host_unavailable", fields: { reason: "not_installed" } },
  ]);

  // Repeated identical failure does not spam duplicate warning logs.
  await vi.advanceTimersByTimeAsync(1_000);
  expect(logger.entries).toHaveLength(1);

  // Tailscale comes online with m1.tailnet.example.
  nextOutcome = runningStatus("M1.Tailnet.Example.");
  await vi.advanceTimersByTimeAsync(1_000);
  expect([...resolver.getAllowedHosts()]).toEqual(["m1.tailnet.example"]);

  // Machine renames to m3.tailnet.example. -> old host is removed.
  nextOutcome = runningStatus("m3.tailnet.example.");
  await vi.advanceTimersByTimeAsync(1_000);
  expect([...resolver.getAllowedHosts()]).toEqual(["m3.tailnet.example"]);

  // Tailscale logs out -> falls back to loopback only and logs warning.
  nextOutcome = {
    ok: true,
    stdout: JSON.stringify({
      BackendState: "NeedsLogin",
      Self: { DNSName: "m3.tailnet.example." },
    }),
  };
  await vi.advanceTimersByTimeAsync(1_000);
  expect([...resolver.getAllowedHosts()]).toEqual([]);
  expect(logger.entries.at(-1)).toEqual({
    level: "warn",
    event: "tailscale_host_unavailable",
    fields: { reason: "not_running", backendState: "NeedsLogin" },
  });

  for (const argv of calls) {
    expect(argv).toEqual(["status", "--json"]);
  }
  await resolver.stop();
});

it("does not block startup when probe hangs, logs once probe times out, and aborts in-flight probe on stop", async () => {
  vi.useFakeTimers();
  const logger = createRecordingLogger();
  const state: {
    resolve: ((out: TailscaleCommandOutcome) => void) | null;
    signal: AbortSignal | null;
  } = { resolve: null, signal: null };

  const resolver = createTailscaleHostResolver({
    refreshSeconds: 1,
    initialSettleGraceMs: 50,
    logger,
    runStatusProbe: ({ signal }) =>
      new Promise<TailscaleCommandOutcome>((resolvePromise) => {
        state.signal = signal;
        state.resolve = resolvePromise;
        signal.addEventListener(
          "abort",
          () => {
            resolvePromise({ ok: false, kind: "failed", detail: "aborted" });
          },
          { once: true },
        );
      }),
  });

  const startPromise = resolver.start();
  await vi.advanceTimersByTimeAsync(50);
  await startPromise;
  expect([...resolver.getAllowedHosts()]).toEqual([]);
  expect(logger.entries).toHaveLength(0);

  // Simulate the hung subprocess timing out at 5s.
  state.resolve?.({
    ok: false,
    kind: "failed",
    detail: `timed out on ${["secret", "tail-net", "ts", "net"].join(".")}`,
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(logger.entries).toEqual([
    {
      level: "warn",
      event: "tailscale_host_unavailable",
      fields: {
        reason: "command_failed",
        detail: "timed out on <redacted-ts-domain>",
      },
    },
  ]);

  // Trigger next poll and stop while in-flight -> aborts cleanly without extra warning log.
  await vi.advanceTimersByTimeAsync(1_000);
  await resolver.stop();
  expect(state.signal?.aborted).toBe(true);
  expect(logger.entries).toHaveLength(1);
});

it("redacts previously resolved custom tailnet domain suffix when a subsequent probe fails", async () => {
  vi.useFakeTimers();
  const logger = createRecordingLogger();
  let nextOutcome: TailscaleCommandOutcome = runningStatus("M1.Tailnet.Example.");

  const resolver = createTailscaleHostResolver({
    refreshSeconds: 1,
    initialSettleGraceMs: 0,
    logger,
    runStatusProbe: () => Promise.resolve(nextOutcome),
  });

  await resolver.start();
  await vi.advanceTimersByTimeAsync(0);
  expect([...resolver.getAllowedHosts()]).toEqual(["m1.tailnet.example"]);

  nextOutcome = {
    ok: false,
    kind: "failed",
    detail: "daemon socket lost for M1.Tailnet.Example. (peer m2.tailnet.example)",
  };
  await vi.advanceTimersByTimeAsync(1_000);
  expect([...resolver.getAllowedHosts()]).toEqual([]);
  expect(logger.entries.at(-1)).toEqual({
    level: "warn",
    event: "tailscale_host_unavailable",
    fields: {
      reason: "command_failed",
      detail: "daemon socket lost for <redacted-ts-domain> (peer <redacted-ts-domain>)",
    },
  });
  expect(JSON.stringify(logger.entries)).not.toContain("tailnet.example");

  await resolver.stop();
});

it("catches synchronous probe throws, rejected promises, and invalid execFile args without unhandled rejections", async () => {
  vi.useFakeTimers();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);

  try {
    const logger = createRecordingLogger();
    const tsDomain = ["crash-node", "tail-55aa", "ts", "net"].join(".");
    let step = 0;

    const resolver = createTailscaleHostResolver({
      refreshSeconds: 1,
      initialSettleGraceMs: 0,
      logger,
      runStatusProbe: () => {
        step += 1;
        if (step === 1) {
          throw new Error(`sync throw hitting ${tsDomain}`);
        }
        if (step === 2) {
          return Promise.reject(new Error(`async reject hitting ${tsDomain}`));
        }
        return Promise.resolve(runningStatus("m1.tailnet.example."));
      },
    });

    await resolver.start();
    await vi.advanceTimersByTimeAsync(0);
    expect([...resolver.getAllowedHosts()]).toEqual([]);
    expect(logger.entries).toEqual([
      {
        level: "warn",
        event: "tailscale_host_unavailable",
        fields: { reason: "exec_error", detail: "sync throw hitting <redacted-ts-domain>" },
      },
    ]);

    // Second cycle rejects asynchronously -> still keeps refresh loop alive and zero unhandled rejections.
    await vi.advanceTimersByTimeAsync(1_000);
    expect([...resolver.getAllowedHosts()]).toEqual([]);

    // Third cycle recovers cleanly!
    await vi.advanceTimersByTimeAsync(1_000);
    expect([...resolver.getAllowedHosts()]).toEqual(["m1.tailnet.example"]);
    await resolver.stop();

    // Default subprocess runner with NUL byte in bin throws synchronously inside execFile -> caught cleanly.
    const badBinLogger = createRecordingLogger();
    const badBinResolver = createTailscaleHostResolver({
      bin: "tailscale\0invalid",
      refreshSeconds: 1,
      initialSettleGraceMs: 0,
      logger: badBinLogger,
    });
    await badBinResolver.start();
    await vi.advanceTimersByTimeAsync(0);
    expect([...badBinResolver.getAllowedHosts()]).toEqual([]);
    expect(badBinLogger.entries[0]?.event).toBe("tailscale_host_unavailable");
    expect(badBinLogger.entries[0]?.fields?.["reason"]).toBe("exec_error");
    await badBinResolver.stop();

    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
