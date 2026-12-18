import { subscribeReconnectWake } from "./foreground-wake.ts";

export type ReconnectLoopOutcome =
  | { readonly action: "stop" }
  | {
      readonly action: "retry";
      readonly resetBackoff: boolean;
      readonly immediate?: boolean;
    };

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

function createAbortableStreamHandle(
  controller: AbortController,
  done: Promise<void>,
): { readonly stop: () => void; readonly done: Promise<void> } {
  return {
    stop(): void {
      controller.abort();
    },
    done,
  };
}

function isSignalAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

async function waitWithReconnectWake(
  delayMs: number,
  outerSignal: AbortSignal,
  waitFn: (delayMs: number, signal: AbortSignal) => Promise<void>,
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
  const unsubscribeWake = subscribeReconnectWake(() => {
    if (!isSignalAborted(outerSignal)) {
      wakeState.woken = true;
      waitController.abort();
      resolveWake();
    }
  });
  try {
    await Promise.race([waitFn(delayMs, waitController.signal), wakePromise]);
    return wakeState.woken && !isSignalAborted(outerSignal);
  } finally {
    unsubscribeWake();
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
): "immediate" | "wait" {
  if (outcome.resetBackoff) {
    state.hasEverConnected = true;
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
  const done = (async (): Promise<void> => {
    const state: RetryBackoffState = {
      backoffStep: 0,
      consecutiveImmediates: 0,
      hasEverConnected: false,
    };
    while (!isSignalAborted(controller.signal)) {
      const outcome = await options.runAttempt(controller.signal, state.hasEverConnected);
      if (outcome.action === "stop" || isSignalAborted(controller.signal)) return;
      const mode = advanceRetryBackoffState(state, outcome);
      options.onBeforeRetry?.();
      if (mode === "immediate") continue;
      const delayMs = computeReconnectBackoffMs(
        state.backoffStep,
        options.initialBackoffMs,
        options.maxBackoffMs,
      );
      const woken = await waitWithReconnectWake(delayMs, controller.signal, waitFn);
      if (woken) {
        state.backoffStep = 0;
        state.consecutiveImmediates = 0;
      } else {
        state.backoffStep += 1;
      }
    }
  })();
  return createAbortableStreamHandle(controller, done);
}
