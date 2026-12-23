import { basename } from "node:path";
import type { TestProject } from "vitest/node";
import {
  getCachedConcurrencyPlan,
  resolveTestConcurrencyPlan,
} from "./test-concurrency-config.ts";
import { acquireDeviceQuota, type QuotaHandle } from "./test-concurrency-quota.ts";

const ACTIVE_LEASE_KEY = Symbol.for("orca-board.test-concurrency.active-lease");

interface ActiveProcessLease {
  refCount: number;
  readonly dispose: () => void;
}

export interface WorkerLimitProjectLike {
  readonly config: { maxWorkers: number };
}

export interface WorkerLimitContextLike extends WorkerLimitProjectLike {
  readonly vitest: {
    readonly config: { maxWorkers: number; readonly watch: boolean };
    readonly projects: readonly WorkerLimitProjectLike[];
    readonly state: { getPaths: () => readonly string[] };
  };
}

function getActiveProcessLease(): ActiveProcessLease | null {
  const stored: unknown = Reflect.get(globalThis, ACTIVE_LEASE_KEY);
  if (
    typeof stored === "object" &&
    stored !== null &&
    typeof Reflect.get(stored, "refCount") === "number" &&
    typeof Reflect.get(stored, "dispose") === "function"
  ) {
    const refCount: unknown = Reflect.get(stored, "refCount");
    const dispose: unknown = Reflect.get(stored, "dispose");
    if (typeof refCount === "number" && typeof dispose === "function") {
      return {
        get refCount() {
          const current: unknown = Reflect.get(stored, "refCount");
          return typeof current === "number" ? current : 0;
        },
        set refCount(next: number) {
          Reflect.set(stored, "refCount", next);
        },
        dispose: () => {
          Reflect.apply(dispose, stored, []);
        },
      };
    }
  }
  return null;
}

/**
 * 这次要跑几个测试文件：vitest 在跑 globalSetup 之前已把筛完（项目、目录、文件名、分片）的清单记进 `state`。
 * 监视模式的文件数会变、清单是空的，都按不设限算。
 */
function countFilesToRun(vitest: WorkerLimitContextLike["vitest"]): number {
  const fileCount = vitest.config.watch ? 0 : vitest.state.getPaths().length;
  return fileCount > 0 ? fileCount : Number.POSITIVE_INFINITY;
}

/** 定这次要几个名额，并把根和每个项目的 `maxWorkers` 压到同一个数（同一组里各项目的 maxWorkers 不一样，vitest 会报错）。 */
export function resolveAndClampRequestedSlots(
  project: WorkerLimitContextLike,
  defaultSlots: number,
  maxDeviceSlots: number,
  writeNotice?: (text: string) => void,
): number {
  const configured = project.vitest.config.maxWorkers;
  const requested =
    Number.isInteger(configured) && configured >= 1 ? configured : defaultSlots;
  const usableSlots = Math.min(requested, countFilesToRun(project.vitest));
  const effectiveSlots = Math.min(usableSlots, maxDeviceSlots);
  for (const { config } of [project.vitest, project, ...project.vitest.projects]) {
    config.maxWorkers = Math.min(config.maxWorkers, effectiveSlots);
  }
  if (usableSlots > maxDeviceSlots) {
    const notify = writeNotice ?? ((text: string) => { process.stderr.write(text); });
    notify(
      `[test-concurrency] 提示：请求的 maxWorkers=${String(requested)} 超过同设备上限 ${String(maxDeviceSlots)}，已自动封顶为 ${String(effectiveSlots)}。\n`,
    );
  }
  return effectiveSlots;
}

function registerProcessLease(handle: QuotaHandle): ActiveProcessLease {
  let disposed = false;
  const onExit = (): void => {
    handle.release();
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    process.off("exit", onExit);
    Reflect.set(globalThis, ACTIVE_LEASE_KEY, null);
    handle.release();
  };

  process.once("exit", onExit);

  const entry: ActiveProcessLease = { refCount: 1, dispose };
  Reflect.set(globalThis, ACTIVE_LEASE_KEY, entry);
  return entry;
}

export default async function setupTestConcurrency(
  project: TestProject,
): Promise<(() => void) | undefined> {
  const plan = getCachedConcurrencyPlan() ?? resolveTestConcurrencyPlan();
  if (plan.mode === "ci-unrestricted") {
    return undefined;
  }

  const existing = getActiveProcessLease();
  if (existing !== null) {
    if (project.config.maxWorkers > plan.maxWorkersPerDevice) {
      project.config.maxWorkers = plan.maxWorkersPerDevice;
    }
    existing.refCount += 1;
    let releasedRef = false;
    return () => {
      if (releasedRef) return;
      releasedRef = true;
      existing.refCount -= 1;
      if (existing.refCount <= 0) {
        existing.dispose();
      }
    };
  }

  const requestedSlots = resolveAndClampRequestedSlots(
    project,
    plan.maxWorkersPerRun,
    plan.maxWorkersPerDevice,
  );
  const rootName = basename(project.vitest.config.root);
  const label = rootName.length > 0 ? rootName : "vitest";
  const handle = await acquireDeviceQuota({
    stateDir: plan.stateDir,
    requestedSlots,
    maxDeviceSlots: plan.maxWorkersPerDevice,
    label,
  });

  const entry = registerProcessLease(handle);
  let releasedRef = false;
  const releaseOneRef = (): void => {
    if (releasedRef) return;
    releasedRef = true;
    entry.refCount -= 1;
    if (entry.refCount <= 0) {
      entry.dispose();
    }
  };

  project.vitest.onClose(releaseOneRef);
  return releaseOneRef;
}
