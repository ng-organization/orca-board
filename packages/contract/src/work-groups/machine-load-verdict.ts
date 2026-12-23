import { z } from "zod";
import { MachineCodeSchema, type MachineCode } from "../shared/identifiers.ts";

export const MACHINE_MEMORY_PRESSURES = ["normal", "warn", "critical", "unknown"] as const;
export const MachineMemoryPressureSchema = z.enum(MACHINE_MEMORY_PRESSURES);
export type MachineMemoryPressure = z.infer<typeof MachineMemoryPressureSchema>;

export const MACHINE_LOAD_STATUSES = ["ok", "unreachable", "probe_timeout", "probe_failed"] as const;
export const MachineLoadStatusSchema = z.enum(MACHINE_LOAD_STATUSES);
export type MachineLoadStatus = z.infer<typeof MachineLoadStatusSchema>;

export const MachineLoadSnapshotSchema = z.strictObject({
  machineCode: MachineCodeSchema,
  status: MachineLoadStatusSchema,
  loadAvg1m: z.number().nonnegative().nullable(),
  cpuCores: z.number().int().positive().nullable(),
  loadPerCore: z.number().nonnegative().nullable(),
  availableMemoryPct: z.number().min(0).max(100).nullable(),
  memoryPressure: MachineMemoryPressureSchema,
  sampledAtMs: z.number(),
});
export type MachineLoadSnapshot = z.infer<typeof MachineLoadSnapshotSchema>;

/** Every reason a load snapshot alone can keep a machine from being idle. All of them are worth waiting for. */
export const MACHINE_LOAD_REASONS = [
  "machine_load_high",
  "machine_memory_pressure",
  "machine_unreachable",
  "machine_probe_timeout",
  "machine_probe_failed",
  "machine_load_missing",
  "machine_cores_missing",
  "machine_memory_missing",
] as const;
export type MachineLoadReason = (typeof MACHINE_LOAD_REASONS)[number];

export interface MachineLoadLimits {
  readonly machineMaxLoadPerCore: number;
  readonly machineMinAvailableMemPct: number;
}

export interface MachineLoadVerdict {
  readonly state: "busy" | "idle" | "unknown";
  readonly reasons: readonly MachineLoadReason[];
}

/** One machine as listed for the owner. `machineLabel` is a real name, so this must never reach the AI CLI. */
export interface MachineOverviewEntry {
  readonly machineCode: MachineCode;
  readonly machineLabel: string | null;
  readonly isLocal: boolean;
  readonly load: MachineLoadSnapshot;
  readonly verdict: MachineLoadVerdict;
}

const FAILED_PROBE_REASONS = {
  unreachable: "machine_unreachable",
  probe_timeout: "machine_probe_timeout",
  probe_failed: "machine_probe_failed",
} as const satisfies Record<Exclude<MachineLoadStatus, "ok">, MachineLoadReason>;

function collectOverLimitReasons(snapshot: MachineLoadSnapshot, limits: MachineLoadLimits): MachineLoadReason[] {
  const reasons: MachineLoadReason[] = [];
  if (snapshot.loadPerCore !== null && snapshot.loadPerCore > limits.machineMaxLoadPerCore) {
    reasons.push("machine_load_high");
  }
  const memBelowLimit =
    snapshot.availableMemoryPct !== null && snapshot.availableMemoryPct < limits.machineMinAvailableMemPct;
  if (memBelowLimit || snapshot.memoryPressure === "warn" || snapshot.memoryPressure === "critical") {
    reasons.push("machine_memory_pressure");
  }
  return reasons;
}

function collectMissingReasons(snapshot: MachineLoadSnapshot): MachineLoadReason[] {
  const reasons: MachineLoadReason[] = [];
  const coresMissing = snapshot.cpuCores === null;
  // A null loadPerCore is explained by missing cores; with cores present it means the load itself is unusable.
  if (snapshot.loadAvg1m === null || (snapshot.loadPerCore === null && !coresMissing)) {
    reasons.push("machine_load_missing");
  }
  if (coresMissing) reasons.push("machine_cores_missing");
  if (snapshot.availableMemoryPct === null) reasons.push("machine_memory_missing");
  return reasons;
}

/**
 * The only place that decides whether a machine is busy, idle, or unknown.
 * Both the board and dispatch admission use it, so they can never disagree.
 */
export function judgeMachineLoad(snapshot: MachineLoadSnapshot, limits: MachineLoadLimits): MachineLoadVerdict {
  if (snapshot.status !== "ok") return { state: "unknown", reasons: [FAILED_PROBE_REASONS[snapshot.status]] };
  const overLimit = collectOverLimitReasons(snapshot, limits);
  if (overLimit.length > 0) return { state: "busy", reasons: overLimit };
  const missing = collectMissingReasons(snapshot);
  return missing.length > 0 ? { state: "unknown", reasons: missing } : { state: "idle", reasons: [] };
}
