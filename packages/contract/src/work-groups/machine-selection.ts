import { z } from "zod";
import { MachineCodeSchema, type MachineCode } from "../shared/identifiers.ts";
import {
  MACHINE_LOAD_REASONS,
  judgeMachineLoad,
  type MachineLoadLimits,
  type MachineLoadSnapshot,
  type MachineMemoryPressure,
} from "./machine-load-verdict.ts";

export * from "./machine-load-verdict.ts";

export const MACHINE_SKIP_REASONS = [
  // Deferrable (queueable) machine reasons
  ...MACHINE_LOAD_REASONS,
  "machine_busy",
  // Permanent per-machine reasons
  "machine_unregistered",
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

export type MachineAdmissionLimits = MachineLoadLimits;

export interface MachineCandidate {
  readonly machineCode: MachineCode;
  readonly registered: boolean;
  readonly configOrder: number;
}

export interface RankCandidateMachinesInput {
  readonly candidates: readonly MachineCandidate[];
  readonly snapshots: ReadonlyMap<MachineCode, MachineLoadSnapshot>;
  /** Only orders admitted machines; never compared against a cap. */
  readonly heavyTaskLoads: ReadonlyMap<MachineCode, number>;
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
  reason: MachineSkipReason,
  allReasons: readonly MachineSkipReason[] = [reason],
): SkippedMachineCandidate {
  return allReasons.length > 1 ? { machineCode, reason, allReasons: [...allReasons] } : { machineCode, reason };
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

function classifyCandidate(candidate: MachineCandidate, input: RankCandidateMachinesInput): ClassificationOutcome {
  const { machineCode, configOrder } = candidate;
  if (!candidate.registered) {
    return { bucket: "rejected", entry: makeSkippedEntry(machineCode, "machine_unregistered") };
  }
  const snapshot = input.snapshots.get(machineCode);
  if (snapshot === undefined) {
    return { bucket: "deferred", entry: makeSkippedEntry(machineCode, "machine_unreachable") };
  }
  // The exemption skips load figures only; a machine that could not be probed still has to wait.
  if (!input.exemptFromLoadAdmission || snapshot.status !== "ok") {
    const { reasons } = judgeMachineLoad(snapshot, input.limits);
    const [firstReason] = reasons;
    if (firstReason !== undefined) {
      return { bucket: "deferred", entry: makeSkippedEntry(machineCode, firstReason, reasons) };
    }
  }
  return {
    bucket: "admitted",
    entry: {
      machineCode,
      effectiveHeavyTaskLoad: input.heavyTaskLoads.get(machineCode) ?? 0,
      loadPerCore: snapshot.loadPerCore,
      memoryPressure: snapshot.memoryPressure,
      configOrder,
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
