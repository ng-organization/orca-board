import {
  judgeMachineLoad,
  type MachineLoadLimits,
  type MachineLoadSnapshot,
  type MachineOverviewEntry,
} from "@orca-board/contract";
import type { ServerLogger } from "../adapters/logger.ts";
import {
  LOAD_PROBE_TIMEOUT_SECONDS,
  type MachineLoadProbeTarget,
  type MachineLoadService,
} from "./machine-load-service.ts";

/**
 * Backstop for a probe that never settles. Later than the probe's own timeout, so its real outcome wins,
 * and early enough to answer within one second after that timeout.
 */
const OVERVIEW_PROBE_DEADLINE_MS = LOAD_PROBE_TIMEOUT_SECONDS * 1_000 + 500;

export interface MachineOverviewTarget extends MachineLoadProbeTarget {
  /** Display name used elsewhere on the board; `machineName` is only the name handed to `hc`. */
  readonly machineLabel: string | null;
}

interface MachineOverviewServiceDeps {
  readonly listTargets: () => readonly MachineOverviewTarget[];
  readonly loadService: Pick<MachineLoadService, "probeMachine">;
  /** Read on every listing, so that a changed limit applies without a restart. */
  readonly limits: () => MachineLoadLimits | Promise<MachineLoadLimits>;
  readonly nowMs?: () => number;
  readonly logger?: ServerLogger;
}

/** The local machine first, the others by machine code with its number read as a number. */
function compareTargets(a: MachineOverviewTarget, b: MachineOverviewTarget): number {
  if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
  return a.machineCode.localeCompare(b.machineCode, "en", { numeric: true });
}

/** Lists the local machine and every registered one with its load and busy / idle / unknown verdict. */
export class MachineOverviewService {
  private readonly deps: MachineOverviewServiceDeps;
  private readonly nowMs: () => number;

  constructor(deps: MachineOverviewServiceDeps) {
    this.deps = deps;
    this.nowMs = deps.nowMs ?? Date.now;
  }

  async list(): Promise<readonly MachineOverviewEntry[]> {
    const limits = await this.deps.limits();
    const targets = [...this.deps.listTargets()].sort(compareTargets);
    return Promise.all(
      targets.map(async (target) => {
        const load = await this.probeWithinDeadline(target);
        return {
          machineCode: target.machineCode,
          machineLabel: target.machineLabel,
          isLocal: target.isLocal,
          load,
          verdict: judgeMachineLoad(load, limits),
        };
      }),
    );
  }

  private async probeWithinDeadline(target: MachineOverviewTarget): Promise<MachineLoadSnapshot> {
    const noData = {
      machineCode: target.machineCode, sampledAtMs: this.nowMs(), memoryPressure: "unknown",
      loadAvg1m: null, cpuCores: null, loadPerCore: null, availableMemoryPct: null,
    } as const;
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<MachineLoadSnapshot>((resolve) => {
      timer = setTimeout(() => {
        this.deps.logger?.warn("machine_overview_probe_deadline", { machineCode: target.machineCode });
        resolve({ ...noData, status: "probe_timeout" });
      }, OVERVIEW_PROBE_DEADLINE_MS);
    });
    try {
      return await Promise.race([this.deps.loadService.probeMachine(target), deadline]);
    } catch (err: unknown) {
      // The error text may carry real host names, so only its type is logged and only the status is returned.
      this.deps.logger?.warn("machine_overview_probe_rejected", {
        machineCode: target.machineCode,
        errorType: err instanceof Error ? err.name : typeof err,
      });
      return { ...noData, status: "probe_failed" };
    } finally {
      clearTimeout(timer);
    }
  }
}
