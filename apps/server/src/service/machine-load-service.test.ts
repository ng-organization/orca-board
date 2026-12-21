import { describe, expect, it, vi } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import {
  LOAD_PROBE_CACHE_TTL_MS,
  LOAD_PROBE_TIMEOUT_SECONDS,
  MachineLoadService,
  REMOTE_LOAD_PROBE_SCRIPT,
  parseLinuxLoadProbeOutput,
  parseMacOsLoadProbeOutput,
} from "./machine-load-service.ts";

const T0 = 1_766_300_000_000;
const REMOTE_TARGET = {
  machineCode: "m2",
  machineName: "remote-box",
  isLocal: false,
  connected: true,
} as const;
const LOCAL_TARGET = {
  machineCode: "m1",
  machineName: "local-box",
  isLocal: true,
  connected: true,
} as const;

const LINUX_NO_PSI = [
  "1.25 1.10 0.90 1/512 12345",
  "16",
  "MemTotal:       16000000 kB",
  "MemFree:          400000 kB",
  "MemAvailable:    8000000 kB",
].join("\n");

describe("MachineLoadService static-import parser checks (#1099)", () => {
  it("exports expected probe constants and parses macOS/Linux outputs", () => {
    expect(LOAD_PROBE_CACHE_TTL_MS).toBe(10_000);
    expect(LOAD_PROBE_TIMEOUT_SECONDS).toBe(3);
    expect(REMOTE_LOAD_PROBE_SCRIPT).toContain("uname -s");
    expect(
      parseMacOsLoadProbeOutput("{ 2.00 1.50 1.00 }\n8\n70\n1\n").memoryPressure,
    ).toBe("normal");
    const linux = parseLinuxLoadProbeOutput(LINUX_NO_PSI);
    expect(linux.availableMemoryPct).toBeCloseTo(50, 2);
    expect(linux.memoryPressure).toBe("normal");
  });
});

describe("MachineLoadService error and local probe checks (#1099)", () => {

  it("handles synchronous throw from execOnMachine without rejecting or leaking message", async () => {
    const warn = vi.fn();
    const service = new MachineLoadService({
      execOnMachine: () => {
        throw new Error("boom alice@example.com /Users/alice/.ssh");
      },
      nowMs: () => T0,
      logger: { ...createNoopLogger(), warn },
    });
    const snapshot = await service.probeMachine(REMOTE_TARGET);
    expect(snapshot.status).toBe("probe_failed");
    expect(JSON.stringify(snapshot)).not.toContain("alice@example.com");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("alice@example.com");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("/Users/alice");
  });

  it("handles async rejection and timeout from execOnMachine gracefully", async () => {
    vi.useFakeTimers();
    try {
      const rejectService = new MachineLoadService({
        execOnMachine: () => Promise.reject(new Error("denied bob@example.org")),
        nowMs: () => T0,
      });
      const failed = await rejectService.probeMachine(REMOTE_TARGET);
      expect(failed.status).toBe("probe_failed");

      const hangService = new MachineLoadService({
        execOnMachine: () => new Promise(() => undefined),
        nowMs: () => T0,
      });
      const pending = hangService.probeMachine(REMOTE_TARGET);
      await vi.advanceTimersByTimeAsync(LOAD_PROBE_TIMEOUT_SECONDS * 1_000);
      expect((await pending).status).toBe("probe_timeout");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("MachineLoadService local probe checks (#1099)", () => {
  it("probes local machine via injected localProbe deps and catches local errors", async () => {
    const service = new MachineLoadService({
      execOnMachine: () => Promise.reject(new Error("must not call remote")),
      nowMs: () => T0,
      localProbe: {
        loadavg: () => [2.5, 2.0, 1.5],
        cpuCount: () => 10,
        probeMemory: () =>
          Promise.resolve({ availableMemoryPct: 65, memoryPressure: "normal" }),
      },
    });
    const ok = await service.probeMachine(LOCAL_TARGET);
    expect(ok).toMatchObject({
      machineCode: "m1",
      status: "ok",
      loadAvg1m: 2.5,
      cpuCores: 10,
      loadPerCore: 0.25,
      availableMemoryPct: 65,
      memoryPressure: "normal",
      sampledAtMs: T0,
    });

    const failing = new MachineLoadService({
      execOnMachine: () => Promise.reject(new Error("must not call remote")),
      nowMs: () => T0,
      localProbe: {
        probeMemory: () => Promise.reject(new Error("local error secret@example.com")),
      },
    });
    expect((await failing.probeMachine(LOCAL_TARGET)).status).toBe("probe_failed");
  });
});
