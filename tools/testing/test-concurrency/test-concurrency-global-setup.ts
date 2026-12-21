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

function resolveRequestedSlots(
  project: TestProject,
  defaultSlots: number,
  maxDeviceSlots: number,
): number {
  const configured: unknown = project.vitest.config.maxWorkers;
  if (typeof configured === "number" && Number.isInteger(configured) && configured >= 1) {
    return Math.min(configured, maxDeviceSlots);
  }
  return Math.min(defaultSlots, maxDeviceSlots);
}

function registerProcessLease(handle: QuotaHandle): ActiveProcessLease {
  let disposed = false;
  const onExit = (): void => {
    handle.release();
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    const hadOtherListeners = process.listenerCount(signal) > 1;
    dispose();
    if (!hadOtherListeners) {
      process.kill(process.pid, signal);
    }
  };
  const onSigint = (): void => { onSignal("SIGINT"); };
  const onSigterm = (): void => { onSignal("SIGTERM"); };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    process.off("exit", onExit);
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    Reflect.set(globalThis, ACTIVE_LEASE_KEY, null);
    handle.release();
  };

  process.once("exit", onExit);
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);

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

  const requestedSlots = resolveRequestedSlots(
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
