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

export const MACHINE_SKIP_REASONS = [
  // Deferrable (queueable) machine reasons
  "machine_unreachable",
  "machine_busy",
  "machine_load_high",
  "machine_memory_pressure",
  "machine_heavy_limit",
  "machine_probe_timeout",
  // Permanent per-machine reasons
  "machine_unregistered",
  "machine_probe_failed",
  "machine_preflight_failed",
  "machine_command_missing",
  "machine_model_unavailable",
  "machine_no_account_binding",
] as const;
export const MachineSkipReasonSchema = z.enum(MACHINE_SKIP_REASONS);
export type MachineSkipReason = z.infer<typeof MachineSkipReasonSchema>;

export const MAX_MACHINE_SELECTION_SKIPPED_SAMPLE = 8;

export const MachineSelectionSkipSampleSchema = z.strictObject({
  machineCode: MachineCodeSchema,
  reason: MachineSkipReasonSchema,
  allReasons: z.array(MachineSkipReasonSchema).optional(),
});
export type MachineSelectionSkipSample = z.infer<typeof MachineSelectionSkipSampleSchema>;

/**
 * AI-CLI-safe machine selection record.
 * Never holds load numbers, memory figures, real machine names, hosts, IPs, or paths.
 */
export const MachineSelectionRecordSchema = z.strictObject({
  selectedMachineCode: MachineCodeSchema.nullable(),
  queued: z.boolean(),
  queueEntryId: z.string().min(1).max(120).optional(),
  totalCandidates: z.number().int().nonnegative(),
  skippedByReason: z.record(z.string(), z.number().int().nonnegative()),
  skippedSample: z.array(MachineSelectionSkipSampleSchema).max(MAX_MACHINE_SELECTION_SKIPPED_SAMPLE),
});
export type MachineSelectionRecord = z.infer<typeof MachineSelectionRecordSchema>;

export interface MachineAdmissionLimits {
  readonly machineMaxLoadPerCore: number;
  readonly machineMinAvailableMemPct: number;
  readonly machineCoresPerHeavyTask: number;
}

export interface MachineCandidate {
  readonly machineCode: MachineCode;
  readonly registered: boolean;
  readonly configOrder: number;
  readonly overrideMaxHeavyTasks?: number;
}

export interface RankCandidateMachinesInput {
  readonly candidates: readonly MachineCandidate[];
  readonly snapshots: ReadonlyMap<MachineCode, MachineLoadSnapshot>;
  readonly heavyTaskLoads: ReadonlyMap<MachineCode, number>;
  readonly effectiveHeavyWorkload: boolean;
  readonly exemptFromLoadAdmission: boolean;
  readonly limits: MachineAdmissionLimits;
}

export interface AdmittedMachineCandidate {
  readonly machineCode: MachineCode;
  readonly memoryCriticalWarning?: boolean;
}

export interface SkippedMachineCandidate {
  readonly machineCode: MachineCode;
  readonly reason: MachineSkipReason;
  readonly allReasons?: readonly MachineSkipReason[];
}

export interface RankCandidateMachinesResult {
  readonly admitted: readonly AdmittedMachineCandidate[];
  readonly deferred: readonly SkippedMachineCandidate[];
  readonly rejected: readonly SkippedMachineCandidate[];
  readonly deferrableMachineCodes: readonly MachineCode[];
  readonly shouldQueue: boolean;
  readonly record: MachineSelectionRecord;
}

interface SortableAdmittedEntry {
  readonly machineCode: MachineCode;
  readonly effectiveHeavyTaskLoad: number;
  readonly loadPerCore: number | null;
  readonly memoryPressure: MachineMemoryPressure;
  readonly configOrder: number;
  readonly memoryCriticalWarning: boolean;
}

type ClassificationOutcome =
  | { readonly bucket: "admitted"; readonly entry: SortableAdmittedEntry }
  | { readonly bucket: "deferred"; readonly entry: SkippedMachineCandidate }
  | { readonly bucket: "rejected"; readonly entry: SkippedMachineCandidate };

/**
 * Resolves the effective max heavy-task concurrency for a machine.
 * Returns `null` when unlimited (either per-machine override 0 or cores-per-task 0).
 */
export function resolveEffectiveMaxHeavyTasks(
  cpuCores: number,
  limits: MachineAdmissionLimits,
  machineOverrideMaxHeavyTasks: number | undefined,
): number | null {
  if (machineOverrideMaxHeavyTasks !== undefined) {
    return machineOverrideMaxHeavyTasks === 0 ? null : machineOverrideMaxHeavyTasks;
  }
  if (limits.machineCoresPerHeavyTask === 0) return null;
  return Math.max(1, Math.floor(cpuCores / limits.machineCoresPerHeavyTask));
}

function memoryPressureRank(pressure: MachineMemoryPressure): number {
  switch (pressure) {
    case "normal":
      return 0;
    case "unknown":
      return 1;
    case "warn":
      return 2;
    case "critical":
      return 3;
  }
}

function compareAdmittedEntries(a: SortableAdmittedEntry, b: SortableAdmittedEntry): number {
  if (a.effectiveHeavyTaskLoad !== b.effectiveHeavyTaskLoad) {
    return a.effectiveHeavyTaskLoad - b.effectiveHeavyTaskLoad;
  }
  const loadA = a.loadPerCore ?? Number.POSITIVE_INFINITY;
  const loadB = b.loadPerCore ?? Number.POSITIVE_INFINITY;
  if (loadA !== loadB) return loadA - loadB;
  const pressureDiff = memoryPressureRank(a.memoryPressure) - memoryPressureRank(b.memoryPressure);
  if (pressureDiff !== 0) return pressureDiff;
  if (a.configOrder !== b.configOrder) return a.configOrder - b.configOrder;
  return a.machineCode < b.machineCode ? -1 : a.machineCode > b.machineCode ? 1 : 0;
}

function makeSkippedEntry(
  machineCode: MachineCode,
  reasons: readonly [MachineSkipReason, ...MachineSkipReason[]],
): SkippedMachineCandidate {
  const [reason] = reasons;
  return reasons.length > 1 ? { machineCode, reason, allReasons: [...reasons] } : { machineCode, reason };
}

function collectBusyReasons(
  snapshot: MachineLoadSnapshot,
  candidate: MachineCandidate,
  heavyTaskLoad: number,
  input: RankCandidateMachinesInput,
): MachineSkipReason[] {
  const reasons: MachineSkipReason[] = [];
  if (snapshot.loadPerCore !== null && snapshot.loadPerCore > input.limits.machineMaxLoadPerCore) {
    reasons.push("machine_load_high");
  }
  const memBelowLimit =
    snapshot.availableMemoryPct !== null && snapshot.availableMemoryPct < input.limits.machineMinAvailableMemPct;
  if (snapshot.memoryPressure === "warn" || snapshot.memoryPressure === "critical" || memBelowLimit) {
    reasons.push("machine_memory_pressure");
  }
  const maxHeavyTasks =
    snapshot.cpuCores !== null
      ? resolveEffectiveMaxHeavyTasks(snapshot.cpuCores, input.limits, candidate.overrideMaxHeavyTasks)
      : candidate.overrideMaxHeavyTasks !== undefined && candidate.overrideMaxHeavyTasks !== 0
        ? candidate.overrideMaxHeavyTasks
        : null;
  if (input.effectiveHeavyWorkload && maxHeavyTasks !== null && heavyTaskLoad >= maxHeavyTasks) {
    reasons.push("machine_heavy_limit");
  }
  return reasons;
}

function buildSelectionRecord(
  selectedMachineCode: MachineCode | null,
  queued: boolean,
  totalCandidates: number,
  deferred: readonly SkippedMachineCandidate[],
  rejected: readonly SkippedMachineCandidate[],
): MachineSelectionRecord {
  const combined = [...deferred, ...rejected];
  const skippedByReason: Record<string, number> = {};
  for (const entry of combined) {
    skippedByReason[entry.reason] = (skippedByReason[entry.reason] ?? 0) + 1;
  }
  const skippedSample: MachineSelectionSkipSample[] = combined
    .slice(0, MAX_MACHINE_SELECTION_SKIPPED_SAMPLE)
    .map((entry) => ({
      machineCode: entry.machineCode,
      reason: entry.reason,
      ...(entry.allReasons !== undefined ? { allReasons: [...entry.allReasons] } : {}),
    }));
  return MachineSelectionRecordSchema.parse({ selectedMachineCode, queued, totalCandidates, skippedByReason, skippedSample });
}

function classifyUnavailable(
  candidate: MachineCandidate,
  snapshot: MachineLoadSnapshot | undefined,
): ClassificationOutcome | null {
  if (!candidate.registered) {
    return { bucket: "rejected", entry: makeSkippedEntry(candidate.machineCode, ["machine_unregistered"]) };
  }
  if (snapshot === undefined || snapshot.status === "unreachable") {
    return { bucket: "deferred", entry: makeSkippedEntry(candidate.machineCode, ["machine_unreachable"]) };
  }
  if (snapshot.status === "probe_timeout") {
    return { bucket: "deferred", entry: makeSkippedEntry(candidate.machineCode, ["machine_probe_timeout"]) };
  }
  if (snapshot.status === "probe_failed") {
    return { bucket: "rejected", entry: makeSkippedEntry(candidate.machineCode, ["machine_probe_failed"]) };
  }
  return null;
}

function classifyCandidate(candidate: MachineCandidate, input: RankCandidateMachinesInput): ClassificationOutcome {
  const snapshot = input.snapshots.get(candidate.machineCode);
  const unavailable = classifyUnavailable(candidate, snapshot);
  if (unavailable !== null || snapshot === undefined) {
    return unavailable ?? { bucket: "deferred", entry: makeSkippedEntry(candidate.machineCode, ["machine_unreachable"]) };
  }
  const effectiveHeavyTaskLoad = input.heavyTaskLoads.get(candidate.machineCode) ?? 0;
  if (!input.exemptFromLoadAdmission) {
    const busyReasons = collectBusyReasons(snapshot, candidate, effectiveHeavyTaskLoad, input);
    const firstReason = busyReasons[0];
    if (firstReason !== undefined) {
      return { bucket: "deferred", entry: makeSkippedEntry(candidate.machineCode, [firstReason, ...busyReasons.slice(1)]) };
    }
  }
  return {
    bucket: "admitted",
    entry: {
      machineCode: candidate.machineCode,
      effectiveHeavyTaskLoad,
      loadPerCore: snapshot.loadPerCore,
      memoryPressure: snapshot.memoryPressure,
      configOrder: candidate.configOrder,
      memoryCriticalWarning: snapshot.memoryPressure === "critical",
    },
  };
}

/**
 * Pure admission filter and deterministic idle-first ranking for candidate machines.
 */
export function rankCandidateMachines(input: RankCandidateMachinesInput): RankCandidateMachinesResult {
  const admittedEntries: SortableAdmittedEntry[] = [];
  const deferred: SkippedMachineCandidate[] = [];
  const rejected: SkippedMachineCandidate[] = [];

  for (const candidate of input.candidates) {
    const outcome = classifyCandidate(candidate, input);
    if (outcome.bucket === "admitted") {
      admittedEntries.push(outcome.entry);
    } else if (outcome.bucket === "deferred") {
      deferred.push(outcome.entry);
    } else {
      rejected.push(outcome.entry);
    }
  }

  admittedEntries.sort(compareAdmittedEntries);
  const admitted: AdmittedMachineCandidate[] = admittedEntries.map((entry) =>
    entry.memoryCriticalWarning
      ? { machineCode: entry.machineCode, memoryCriticalWarning: true }
      : { machineCode: entry.machineCode },
  );
  const shouldQueue = admitted.length === 0 && deferred.length > 0;
  const record = buildSelectionRecord(admitted[0]?.machineCode ?? null, shouldQueue, input.candidates.length, deferred, rejected);

  return {
    admitted,
    deferred,
    rejected,
    deferrableMachineCodes: deferred.map((entry) => entry.machineCode),
    shouldQueue,
    record,
  };
}
