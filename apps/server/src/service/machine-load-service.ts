import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { cpus, loadavg } from "node:os";
import type {
  MachineCode,
  MachineLoadSnapshot,
  MachineLoadStatus,
  MachineMemoryPressure,
} from "@orca-board/contract";
import type { HerdrExecResult } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import {
  mapMacOsPressureLevel,
  parseCombinedRemoteLoadOutput,
  parseLinuxLoadProbeOutput,
  parseLinuxPsiMemoryPressure,
  parseMacOsLoadProbeOutput,
  parseMemInfoAvailablePct,
  parseStrictNonNegativeFloat,
  type MachineLoadProbeMetrics,
} from "./machine-load-parsers.ts";

export { parseLinuxLoadProbeOutput, parseMacOsLoadProbeOutput, type MachineLoadProbeMetrics };

export const LOAD_PROBE_CACHE_TTL_MS = 10_000;
export const LOAD_PROBE_TIMEOUT_SECONDS = 3;
const LOAD_PROBE_TIMEOUT_MS = LOAD_PROBE_TIMEOUT_SECONDS * 1_000;

/**
 * Fixed read-only POSIX shell script with zero external input interpolation.
 * Outputs `uname -s` on line 1, followed by raw platform-specific metrics.
 * Every single-value command sits in `echo "$(...)"`, which prints exactly one line even when the command fails.
 */
export const REMOTE_LOAD_PROBE_SCRIPT = [
  "os=$(uname -s)",
  'printf "%s\\n" "$os"',
  'if [ "$os" = "Darwin" ]; then',
  '  echo "$(sysctl -n vm.loadavg)"',
  '  echo "$(sysctl -n hw.ncpu)"',
  '  echo "$(sysctl -n kern.memorystatus_level)"',
  '  echo "$(sysctl -n kern.memorystatus_vm_pressure_level)"',
  'elif [ "$os" = "Linux" ]; then',
  '  echo "$(cat /proc/loadavg)"',
  '  echo "$(nproc)"',
  "  cat /proc/meminfo",
  "  if [ -r /proc/pressure/memory ]; then cat /proc/pressure/memory || true; fi",
  "else",
  "  exit 1",
  "fi",
].join("\n");

export interface LocalMemoryProbeResult {
  readonly availableMemoryPct: number | null;
  readonly memoryPressure: MachineMemoryPressure;
}

export interface LocalLoadProbeDeps {
  readonly platform?: () => NodeJS.Platform;
  readonly loadavg?: () => readonly number[];
  readonly cpuCount?: () => number;
  readonly probeMemory?: () => Promise<LocalMemoryProbeResult>;
}

export interface MachineLoadServiceDeps {
  readonly execOnMachine: (
    machineName: string,
    argv: readonly string[],
    timeoutSeconds: number,
    machineCode: MachineCode,
  ) => Promise<HerdrExecResult>;
  readonly nowMs?: () => number;
  readonly logger?: ServerLogger;
  readonly localProbe?: LocalLoadProbeDeps;
}

export interface MachineLoadProbeTarget {
  readonly machineCode: MachineCode;
  readonly machineName: string;
  readonly isLocal: boolean;
  readonly connected: boolean;
}

export interface MachineLoadProbeOptions {
  readonly bypassCache?: boolean;
}

type ProbeOutcome =
  | { readonly ok: true; readonly metrics: MachineLoadProbeMetrics }
  | { readonly ok: false; readonly status: Exclude<MachineLoadStatus, "ok">; readonly reasonCode: string };

type TimeoutRaceResult<T> =
  | { readonly timedOut: false; readonly failed: false; readonly value: T }
  | { readonly timedOut: false; readonly failed: true; readonly reasonCode: string }
  | { readonly timedOut: true };

function classifyErrorReason(err: unknown, fallback: string): string {
  if (err instanceof TypeError) return "type_error";
  if (err instanceof RangeError) return "range_error";
  if (err instanceof Error) return fallback;
  return "non_error_throw";
}

function execText(command: string, args: readonly string[], timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs, encoding: "utf8" }, (err, stdout) => {
      resolve(err === null ? stdout : null);
    });
  });
}

async function readOptionalFile(filePath: string): Promise<string> {
  try {
    return await readFile(filePath, "utf8");
  } catch (err: unknown) {
    if (typeof err === "object" && err !== null && "code" in err && (err.code === "ENOENT" || err.code === "EACCES")) {
      return "";
    }
    throw err;
  }
}

async function probeLocalMemoryDefault(platform: NodeJS.Platform): Promise<LocalMemoryProbeResult> {
  if (platform === "darwin") {
    const [levelOut, pressureOut] = await Promise.all([
      execText("sysctl", ["-n", "kern.memorystatus_level"], LOAD_PROBE_TIMEOUT_MS),
      execText("sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], LOAD_PROBE_TIMEOUT_MS),
    ]);
    const pct = levelOut === null ? null : parseStrictNonNegativeFloat(levelOut.trim());
    return {
      availableMemoryPct: pct !== null && pct <= 100 ? pct : null,
      memoryPressure: pressureOut === null ? "unknown" : mapMacOsPressureLevel(pressureOut),
    };
  }
  if (platform === "linux") {
    const [memInfoText, psiText] = await Promise.all([
      readOptionalFile("/proc/meminfo"),
      readOptionalFile("/proc/pressure/memory"),
    ]);
    const availableMemoryPct = parseMemInfoAvailablePct(
      memInfoText.split(/\r?\n/u).map((l) => l.trim()),
    );
    return {
      availableMemoryPct,
      memoryPressure: parseLinuxPsiMemoryPressure(
        psiText.split(/\r?\n/u).map((l) => l.trim()),
        availableMemoryPct !== null ? "normal" : "unknown",
      ),
    };
  }
  return { availableMemoryPct: null, memoryPressure: "unknown" };
}

function makeFailedSnapshot(
  machineCode: MachineCode,
  status: Exclude<MachineLoadStatus, "ok">,
  sampledAtMs: number,
): MachineLoadSnapshot {
  return {
    machineCode,
    status,
    loadAvg1m: null,
    cpuCores: null,
    loadPerCore: null,
    availableMemoryPct: null,
    memoryPressure: "unknown",
    sampledAtMs,
  };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<TimeoutRaceResult<T>> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      finish({ timedOut: true });
    }, timeoutMs);
    timer.unref();
    const finish = (result: TimeoutRaceResult<T>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    promise.then(
      (value) => {
        finish({ timedOut: false, failed: false, value });
      },
      (err: unknown) => {
        finish({ timedOut: false, failed: true, reasonCode: classifyErrorReason(err, "exec_rejected") });
      },
    );
  });
}

export class MachineLoadService {
  private readonly execOnMachine: MachineLoadServiceDeps["execOnMachine"];
  private readonly nowMs: () => number;
  private readonly logger: ServerLogger | undefined;
  private readonly localProbe: LocalLoadProbeDeps;
  private readonly cache = new Map<MachineCode, MachineLoadSnapshot>();
  private readonly inFlight = new Map<MachineCode, Promise<MachineLoadSnapshot>>();

  constructor(deps: MachineLoadServiceDeps) {
    this.execOnMachine = deps.execOnMachine;
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.logger = deps.logger;
    this.localProbe = deps.localProbe ?? {};
  }

  async probeMachine(
    target: MachineLoadProbeTarget,
    options?: MachineLoadProbeOptions,
  ): Promise<MachineLoadSnapshot> {
    if (!target.connected) {
      return makeFailedSnapshot(target.machineCode, "unreachable", this.nowMs());
    }
    if (options?.bypassCache !== true) {
      const cached = this.cache.get(target.machineCode);
      if (cached !== undefined && this.nowMs() - cached.sampledAtMs < LOAD_PROBE_CACHE_TTL_MS) {
        return cached;
      }
      const existing = this.inFlight.get(target.machineCode);
      if (existing !== undefined) return existing;
    }
    const task = this.executeProbe(target);
    this.inFlight.set(target.machineCode, task);
    try {
      const snapshot = await task;
      if (this.inFlight.get(target.machineCode) === task) {
        this.cache.set(target.machineCode, snapshot);
      }
      return snapshot;
    } finally {
      if (this.inFlight.get(target.machineCode) === task) {
        this.inFlight.delete(target.machineCode);
      }
    }
  }

  private async executeProbe(target: MachineLoadProbeTarget): Promise<MachineLoadSnapshot> {
    const sampledAtMs = this.nowMs();
    const outcome = target.isLocal ? await this.runLocalProbe() : await this.runRemoteProbe(target);
    if (!outcome.ok) {
      this.logger?.warn("machine_load_probe_failed", {
        machineCode: target.machineCode,
        status: outcome.status,
        reasonCode: outcome.reasonCode,
      });
      return makeFailedSnapshot(target.machineCode, outcome.status, sampledAtMs);
    }
    return { machineCode: target.machineCode, status: "ok", ...outcome.metrics, sampledAtMs };
  }

  private async runLocalProbe(): Promise<ProbeOutcome> {
    try {
      const readLoad = this.localProbe.loadavg ?? loadavg;
      const readCpuCount = this.localProbe.cpuCount ?? (() => cpus().length);
      const readPlatform = this.localProbe.platform ?? (() => process.platform);
      const probeMem = this.localProbe.probeMemory ?? (() => probeLocalMemoryDefault(readPlatform()));
      const loadAvg1m = readLoad()[0] ?? null;
      const cpuCoresRaw = readCpuCount();
      const cpuCores = cpuCoresRaw > 0 ? Math.floor(cpuCoresRaw) : null;
      const mem = await probeMem();
      const loadPerCore = loadAvg1m !== null && cpuCores !== null ? loadAvg1m / cpuCores : null;
      return { ok: true, metrics: { loadAvg1m, cpuCores, loadPerCore, ...mem } };
    } catch (err: unknown) {
      return { ok: false, status: "probe_failed", reasonCode: classifyErrorReason(err, "local_probe_error") };
    }
  }

  private async runRemoteProbe({ machineName, machineCode }: MachineLoadProbeTarget): Promise<ProbeOutcome> {
    let pending: Promise<HerdrExecResult>;
    try {
      pending = this.execOnMachine(
        machineName,
        ["sh", "-c", REMOTE_LOAD_PROBE_SCRIPT],
        LOAD_PROBE_TIMEOUT_SECONDS,
        machineCode,
      );
    } catch (err: unknown) {
      return {
        ok: false,
        status: "probe_failed",
        reasonCode: classifyErrorReason(err, "exec_rejected"),
      };
    }
    const raced = await withTimeout(pending, LOAD_PROBE_TIMEOUT_MS);
    if (raced.timedOut) return { ok: false, status: "probe_timeout", reasonCode: "timed_out" };
    if (raced.failed) return { ok: false, status: "probe_failed", reasonCode: raced.reasonCode };
    if (raced.value.timed_out) return { ok: false, status: "probe_timeout", reasonCode: "timed_out" };
    if (raced.value.code !== 0) return { ok: false, status: "probe_failed", reasonCode: "non_zero_exit" };
    try {
      return { ok: true, metrics: parseCombinedRemoteLoadOutput(raced.value.stdout.toString("utf8")) };
    } catch (err: unknown) {
      return { ok: false, status: "probe_failed", reasonCode: classifyErrorReason(err, "parse_error") };
    }
  }
}
