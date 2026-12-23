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

function runningStatus(
  dnsName: string,
  options?: { readonly magicDns?: boolean; readonly https?: boolean },
): TailscaleCommandOutcome {
  const host = dnsName.replace(/\.+$/u, "").toLowerCase();
  const magicDns = options?.magicDns ?? true;
  const https = options?.https ?? true;
  return {
    ok: true,
    stdout: JSON.stringify({
      BackendState: "Running",
      MagicDNSSuffix: magicDns ? "tailnet.example" : "",
      CurrentTailnet: { MagicDNSEnabled: magicDns },
      CertDomains: https ? [host] : [],
      Self: { DNSName: dnsName },
    }),
  };
}

function httpsServeOutcome(
  host: string,
  httpsPort: 443 | 8443,
  backendPort: number,
  funnel = false,
): TailscaleCommandOutcome {
  const key = `${host}:${String(httpsPort)}`;
  const loopbackPrefix = ["http", "://"].join("");
  return {
    ok: true,
    stdout: JSON.stringify({
      TCP: { [String(httpsPort)]: { HTTPS: true } },
      Web: { [key]: { Handlers: { "/": { Proxy: `${loopbackPrefix}127.0.0.1:${String(backendPort)}` } } } },
      ...(funnel ? { AllowFunnel: { [key]: true } } : {}),
    }),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

it("queries status --json (and serve status --json when running), replaces renamed hosts, and clears state when logged out", async () => {
  vi.useFakeTimers();
  const logger = createRecordingLogger();
  const calls: TailscaleReadOnlyArgs[] = [];
  let nextStatusOutcome: TailscaleCommandOutcome = { ok: false, kind: "not_installed" };
  let nextServeOutcome: TailscaleCommandOutcome = { ok: true, stdout: "{}" };
  const resolver = createTailscaleHostResolver({
    platform: "linux", refreshSeconds: 1, initialSettleGraceMs: 0, logger,
    runStatusProbe: ({ args }) => {
      calls.push(args);
      return Promise.resolve(args[0] === "serve" ? nextServeOutcome : nextStatusOutcome);
    },
  });

  expect(resolver.getHostStatus()).toEqual({ status: "pending" });
  await resolver.start();
  await vi.advanceTimersByTimeAsync(0);
  expect([...resolver.getAllowedHosts()]).toEqual([]);
  expect(resolver.getHostStatus()).toEqual({ status: "unavailable", reason: "not_installed" });
  expect(resolver.getPairingBoardUrl(48120)).toBeNull();
  expect(logger.entries).toEqual([{ level: "warn", event: "tailscale_host_unavailable", fields: { reason: "not_installed" } }]);

  await vi.advanceTimersByTimeAsync(1_000);
  expect(logger.entries).toHaveLength(1);

  const httpsPrefix = ["https", "://"].join("");
  nextStatusOutcome = runningStatus("M1.Tailnet.Example.");
  nextServeOutcome = httpsServeOutcome("m1.tailnet.example", 443, 48120);
  await vi.advanceTimersByTimeAsync(1_000);
  expect([...resolver.getAllowedHosts()]).toEqual(["m1.tailnet.example"]);
  expect(resolver.getHostStatus()).toEqual({ status: "ready" });
  expect(resolver.getPairingBoardUrl(48120)).toBe(`${httpsPrefix}m1.tailnet.example`);
  expect(resolver.getPairingBoardUrl(48121)).toBeNull();

  nextStatusOutcome = runningStatus("m3.tailnet.example.");
  nextServeOutcome = httpsServeOutcome("m3.tailnet.example", 8443, 48120);
  await vi.advanceTimersByTimeAsync(1_000);
  expect([...resolver.getAllowedHosts()]).toEqual(["m3.tailnet.example"]);
  expect(resolver.getHostStatus()).toEqual({ status: "ready" });
  expect(resolver.getPairingBoardUrl(48120)).toBe(`${httpsPrefix}m3.tailnet.example:8443`);

  nextStatusOutcome = { ok: true, stdout: JSON.stringify({ BackendState: "NeedsLogin", Self: { DNSName: "m3.tailnet.example." } }) };
  await vi.advanceTimersByTimeAsync(1_000);
  expect([...resolver.getAllowedHosts()]).toEqual([]);
  expect(resolver.getHostStatus()).toEqual({ status: "unavailable", reason: "not_running" });
  expect(resolver.getPairingBoardUrl(48120)).toBeNull();
  expect(logger.entries.at(-1)).toEqual({ level: "warn", event: "tailscale_host_unavailable", fields: { reason: "not_running", backendState: "NeedsLogin" } });
  expect(calls).toEqual([
    ["status", "--json"], ["status", "--json"],
    ["status", "--json"], ["serve", "status", "--json"],
    ["status", "--json"], ["serve", "status", "--json"],
    ["status", "--json"],
  ]);
  await resolver.stop();
});

it("keeps getAllowedHosts active while returning null boardUrl when serve is missing, failing, Funnel-enabled, or HTTPS is off", async () => {
  vi.useFakeTimers();
  const logger = createRecordingLogger();
  let nextStatus: TailscaleCommandOutcome = runningStatus("m1.tailnet.example.");
  let nextServe: TailscaleCommandOutcome = { ok: false, kind: "failed", detail: "serve unavailable" };
  const resolver = createTailscaleHostResolver({
    platform: "linux", refreshSeconds: 1, initialSettleGraceMs: 0, logger,
    runStatusProbe: ({ args }) => Promise.resolve(args[0] === "serve" ? nextServe : nextStatus),
  });

  await resolver.start();
  await vi.advanceTimersByTimeAsync(0);
  expect([...resolver.getAllowedHosts()]).toEqual(["m1.tailnet.example"]);
  expect(resolver.getPairingBoardUrl(48120)).toBeNull();

  nextServe = httpsServeOutcome("m1.tailnet.example", 443, 48120, true);
  await vi.advanceTimersByTimeAsync(1_000);
  expect([...resolver.getAllowedHosts()]).toEqual(["m1.tailnet.example"]);
  expect(resolver.getPairingBoardUrl(48120)).toBeNull();

  nextStatus = runningStatus("m1.tailnet.example.", { https: false });
  nextServe = httpsServeOutcome("m1.tailnet.example", 443, 48120, false);
  await vi.advanceTimersByTimeAsync(1_000);
  expect([...resolver.getAllowedHosts()]).toEqual(["m1.tailnet.example"]);
  expect(resolver.getPairingBoardUrl(48120)).toBeNull();
  await resolver.stop();
});

it("does not block startup when probe hangs, logs once probe times out, and aborts in-flight probe on stop", async () => {
  vi.useFakeTimers();
  const logger = createRecordingLogger();
  const state: { resolve: ((out: TailscaleCommandOutcome) => void) | null; signal: AbortSignal | null } = { resolve: null, signal: null };
  const resolver = createTailscaleHostResolver({
    platform: "linux", refreshSeconds: 1, initialSettleGraceMs: 50, logger,
    runStatusProbe: ({ signal }) =>
      new Promise<TailscaleCommandOutcome>((resolvePromise) => {
        state.signal = signal;
        state.resolve = resolvePromise;
        signal.addEventListener("abort", () => { resolvePromise({ ok: false, kind: "failed", detail: "aborted" }); }, { once: true });
      }),
  });

  const startPromise = resolver.start();
  await vi.advanceTimersByTimeAsync(50);
  await startPromise;
  expect([...resolver.getAllowedHosts()]).toEqual([]);
  expect(resolver.getHostStatus()).toEqual({ status: "pending" });
  expect(logger.entries).toHaveLength(0);

  state.resolve?.({ ok: false, kind: "failed", detail: `timed out on ${["secret", "tail-net", "ts", "net"].join(".")}` });
  await vi.advanceTimersByTimeAsync(0);
  expect(resolver.getHostStatus()).toEqual({ status: "unavailable", reason: "command_failed" });
  expect(logger.entries).toEqual([{
    level: "warn", event: "tailscale_host_unavailable",
    fields: { reason: "command_failed", detail: "timed out on <redacted-ts-domain>" },
  }]);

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
    platform: "linux", refreshSeconds: 1, initialSettleGraceMs: 0, logger,
    runStatusProbe: ({ args }) => Promise.resolve(args[0] === "serve" ? { ok: true, stdout: "{}" } : nextOutcome),
  });

  await resolver.start();
  await vi.advanceTimersByTimeAsync(0);
  expect([...resolver.getAllowedHosts()]).toEqual(["m1.tailnet.example"]);

  nextOutcome = { ok: false, kind: "failed", detail: "daemon socket lost for M1.Tailnet.Example. (peer m2.tailnet.example)" };
  await vi.advanceTimersByTimeAsync(1_000);
  expect([...resolver.getAllowedHosts()]).toEqual(["m1.tailnet.example"]);
  expect(logger.entries.at(-1)).toEqual({
    level: "warn", event: "tailscale_host_unavailable",
    fields: {
      reason: "command_failed",
      detail: "daemon socket lost for <redacted-ts-domain> (peer <redacted-ts-domain>)",
      keepalive: true,
      consecutiveFailures: 1,
    },
  });
  expect(JSON.stringify(logger.entries)).not.toContain("tailnet.example");
  await resolver.stop();
});

it("tracks getHostStatus across invalid_json, missing_dns_name, and exec_error without leaking sensitive details", async () => {
  vi.useFakeTimers();
  const logger = createRecordingLogger();
  const secretDomain = ["node-a", "tail-priv", "ts", "net"].join(".");
  let nextStatus: TailscaleCommandOutcome = {
    ok: true,
    stdout: `The Tailscale GUI failed to start (${secretDomain} /Users/secret/path)`,
  };
  const resolver = createTailscaleHostResolver({
    platform: "linux", refreshSeconds: 1, initialSettleGraceMs: 0, logger,
    runStatusProbe: ({ args }) => Promise.resolve(args[0] === "serve" ? { ok: true, stdout: "{}" } : nextStatus),
  });

  await resolver.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(resolver.getHostStatus()).toEqual({ status: "unavailable", reason: "invalid_json" });
  expect(JSON.stringify(resolver.getHostStatus())).not.toContain(secretDomain);
  expect(JSON.stringify(resolver.getHostStatus())).not.toContain("/Users/secret");

  nextStatus = { ok: true, stdout: JSON.stringify({ BackendState: `Stopped (${secretDomain} /Users/secret/path)` }) };
  await vi.advanceTimersByTimeAsync(1_000);
  expect(resolver.getHostStatus()).toEqual({ status: "unavailable", reason: "not_running" });
  expect(JSON.stringify(resolver.getHostStatus())).not.toContain("backendState");
  expect(JSON.stringify(logger.entries)).not.toContain(secretDomain);

  nextStatus = { ok: true, stdout: JSON.stringify({ BackendState: "Running", Self: {} }) };
  await vi.advanceTimersByTimeAsync(1_000);
  expect(resolver.getHostStatus()).toEqual({ status: "unavailable", reason: "missing_dns_name" });

  nextStatus = runningStatus("m1.tailnet.example.");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(resolver.getHostStatus()).toEqual({ status: "ready" });
  expect(JSON.stringify(resolver.getHostStatus())).not.toContain("m1.tailnet.example");
  await resolver.stop();
});

it("catches synchronous probe throws, rejected promises, and invalid execFile args without unhandled rejections", async () => {
  vi.useFakeTimers();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const logger = createRecordingLogger();
    const tsDomain = ["crash-node", "tail-55aa", "ts", "net"].join(".");
    let statusStep = 0;
    const resolver = createTailscaleHostResolver({
      platform: "linux", refreshSeconds: 1, initialSettleGraceMs: 0, logger,
      runStatusProbe: ({ args }) => {
        if (args[0] === "serve") return Promise.reject(new Error(`serve probe failed on ${tsDomain}`));
        statusStep += 1;
        if (statusStep === 1) throw new Error(`sync throw hitting ${tsDomain}`);
        if (statusStep === 2) return Promise.reject(new Error(`async reject hitting ${tsDomain}`));
        return Promise.resolve(runningStatus("m1.tailnet.example."));
      },
    });

    await resolver.start();
    await vi.advanceTimersByTimeAsync(0);
    expect([...resolver.getAllowedHosts()]).toEqual([]);
    expect(resolver.getHostStatus()).toEqual({ status: "unavailable", reason: "exec_error" });
    expect(logger.entries).toEqual([{
      level: "warn", event: "tailscale_host_unavailable",
      fields: { reason: "exec_error", detail: "sync throw hitting <redacted-ts-domain>" },
    }]);

    await vi.advanceTimersByTimeAsync(1_000);
    expect([...resolver.getAllowedHosts()]).toEqual([]);

    await vi.advanceTimersByTimeAsync(1_000);
    expect([...resolver.getAllowedHosts()]).toEqual(["m1.tailnet.example"]);
    expect(resolver.getHostStatus()).toEqual({ status: "ready" });
    expect(resolver.getPairingBoardUrl(48120)).toBeNull();
    await resolver.stop();

    const badBinLogger = createRecordingLogger();
    const badBinResolver = createTailscaleHostResolver({ platform: "linux", bin: "tailscale\0invalid", refreshSeconds: 1, initialSettleGraceMs: 0, logger: badBinLogger });
    await badBinResolver.start();
    await vi.advanceTimersByTimeAsync(0);
    expect([...badBinResolver.getAllowedHosts()]).toEqual([]);
    expect(badBinResolver.getHostStatus()).toEqual({ status: "unavailable", reason: "exec_error" });
    expect(badBinLogger.entries[0]?.fields?.["reason"]).toBe("exec_error");
    await badBinResolver.stop();
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
