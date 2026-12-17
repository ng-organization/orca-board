export type ReconnectLoopOutcome =
  | { readonly action: "stop" }
  | { readonly action: "retry"; readonly resetBackoff: boolean };

export function waitForReconnectDelay(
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

export function computeReconnectBackoffMs(
  attempt: number,
  initialMs: number,
  maxMs: number,
): number {
  const scaled = initialMs * 2 ** Math.min(attempt, 6);
  return Math.min(scaled, maxMs);
}

export function createAbortableStreamHandle(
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
    let attempt = 0;
    let hasEverConnected = false;
    while (!isSignalAborted(controller.signal)) {
      const outcome = await options.runAttempt(controller.signal, hasEverConnected);
      if (outcome.action === "stop" || isSignalAborted(controller.signal)) return;
      if (outcome.resetBackoff) hasEverConnected = true;
      attempt = outcome.resetBackoff ? 1 : attempt + 1;
      options.onBeforeRetry?.();
      await waitFn(
        computeReconnectBackoffMs(Math.max(0, attempt - 1), options.initialBackoffMs, options.maxBackoffMs),
        controller.signal,
      );
    }
  })();
  return createAbortableStreamHandle(controller, done);
}
