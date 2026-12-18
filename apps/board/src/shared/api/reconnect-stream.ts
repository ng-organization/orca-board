import { subscribeReconnectWake } from "./foreground-wake.ts";

export type ReconnectLoopOutcome =
  | { readonly action: "stop" }
  | {
      readonly action: "retry";
      readonly resetBackoff: boolean;
      readonly immediate?: boolean;
    };

interface WakeMonitor {
  wokeDuringAttempt: boolean;
  onWaitWake: (() => void) | null;
  readonly dispose: () => void;
}

function waitForReconnectDelay(
  delayMs: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = (): void => {
      globalThis.clearTimeout(timer);
      resolve();
    };
    const timer = globalThis.setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function computeReconnectBackoffMs(
  attempt: number,
  initialMs: number,
  maxMs: number,
): number {
  const scaled = initialMs * 2 ** Math.min(attempt, 6);
  return Math.min(scaled, maxMs);
}

function isSignalAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function createWakeMonitor(outerSignal: AbortSignal): WakeMonitor {
  let disposed = false;
  let unsubscribe: () => void = () => undefined;
  const monitor: WakeMonitor = {
    wokeDuringAttempt: false,
    onWaitWake: null,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      monitor.onWaitWake = null;
      unsubscribe();
    },
  };
  unsubscribe = subscribeReconnectWake(() => {
    if (disposed || isSignalAborted(outerSignal)) return;
    if (monitor.onWaitWake !== null) {
      monitor.onWaitWake();
    } else {
      monitor.wokeDuringAttempt = true;
    }
  });
  return monitor;
}

async function waitWithReconnectWake(
  delayMs: number,
  outerSignal: AbortSignal,
  waitFn: (delayMs: number, signal: AbortSignal) => Promise<void>,
  monitor: WakeMonitor,
): Promise<boolean> {
  if (isSignalAborted(outerSignal)) {
    return false;
  }
  const waitController = new AbortController();
  const wakeState = { woken: false };
  let resolveWake: () => void = () => undefined;
  const wakePromise = new Promise<void>((resolve) => {
    resolveWake = resolve;
  });
  const onOuterAbort = (): void => {
    waitController.abort();
    resolveWake();
  };
  outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  monitor.onWaitWake = (): void => {
    wakeState.woken = true;
    waitController.abort();
    resolveWake();
  };
  try {
    await Promise.race([waitFn(delayMs, waitController.signal), wakePromise]);
    return wakeState.woken && !isSignalAborted(outerSignal);
  } finally {
    monitor.onWaitWake = null;
    outerSignal.removeEventListener("abort", onOuterAbort);
  }
}

interface RetryBackoffState {
  backoffStep: number;
  consecutiveImmediates: number;
  hasEverConnected: boolean;
}

function advanceRetryBackoffState(
  state: RetryBackoffState,
  outcome: Extract<ReconnectLoopOutcome, { readonly action: "retry" }>,
  wokeDuringAttempt: boolean,
): "immediate" | "wait" {
  if (outcome.resetBackoff) {
    state.hasEverConnected = true;
  }
  if (wokeDuringAttempt) {
    state.backoffStep = 0;
    state.consecutiveImmediates = 0;
    return "immediate";
  }
  if (outcome.immediate === true) {
    state.consecutiveImmediates += 1;
    if (state.consecutiveImmediates === 1) {
      state.backoffStep = 0;
      return "immediate";
    }
    state.backoffStep = state.consecutiveImmediates - 2;
    return "wait";
  }
  state.consecutiveImmediates = 0;
  if (outcome.resetBackoff) {
    state.backoffStep = 0;
  }
  return "wait";
}

export function startAbortableReconnectLoop(options: {
  readonly runAttempt: (
    signal: AbortSignal,
    isReconnect: boolean,
  ) => Promise<ReconnectLoopOutcome>;
  readonly onBeforeRetry?: () => void;
  readonly initialBackoffMs: number;
  readonly maxBackoffMs: number;
  readonly waitForReconnect?: (delayMs: number, signal: AbortSignal) => Promise<void>;
}): { readonly stop: () => void; readonly done: Promise<void> } {
  const controller = new AbortController();
  const waitFn = options.waitForReconnect ?? waitForReconnectDelay;
  const monitor = createWakeMonitor(controller.signal);
  const done = (async (): Promise<void> => {
    try {
      const state: RetryBackoffState = {
        backoffStep: 0,
        consecutiveImmediates: 0,
        hasEverConnected: false,
      };
      while (!isSignalAborted(controller.signal)) {
        monitor.wokeDuringAttempt = false;
        const outcome = await options.runAttempt(controller.signal, state.hasEverConnected);
        if (outcome.action === "stop" || isSignalAborted(controller.signal)) return;
        const woke = monitor.wokeDuringAttempt;
        monitor.wokeDuringAttempt = false;
        const mode = advanceRetryBackoffState(state, outcome, woke);
        options.onBeforeRetry?.();
        if (mode === "immediate") continue;
        const delayMs = computeReconnectBackoffMs(
          state.backoffStep,
          options.initialBackoffMs,
          options.maxBackoffMs,
        );
        const woken = await waitWithReconnectWake(delayMs, controller.signal, waitFn, monitor);
        if (woken) {
          state.backoffStep = 0;
          state.consecutiveImmediates = 0;
        } else {
          state.backoffStep += 1;
        }
      }
    } finally {
      monitor.dispose();
    }
  })();
  return {
    stop(): void {
      monitor.dispose();
      controller.abort();
    },
    done,
  };
}
