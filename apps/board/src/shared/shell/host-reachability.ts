export const HEALTH_PROBE_PATH = "/health";
const HEALTH_PROBE_TIMEOUT_MS = 3_000;

type HostReachabilityVerdict = "unreachable" | "reachable" | "indeterminate";

export interface HostReachabilityProbeOptions {
  readonly fetchHealth?: ((init: RequestInit) => Promise<Response>) | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface HostReachabilityProbe {
  start(onVerdict: (verdict: HostReachabilityVerdict) => void): void;
  cancel(): void;
}

interface ProbeState {
  generation: number;
  timer: ReturnType<typeof globalThis.setTimeout> | null;
  controller: AbortController | null;
}

export function isNavigatorOffline(): boolean {
  return typeof navigator !== "undefined" && !navigator.onLine;
}

export function isFetchNetworkError(err: unknown): boolean {
  if (err instanceof TypeError) return true;
  if (typeof err === "object" && err !== null && "name" in err) {
    return err.name === "TypeError" || err.name === "NetworkError";
  }
  return false;
}

export function formatWithTailscaleHint(template: string, hint: string): string {
  return template.replace("{hint}", hint);
}

function defaultFetchHealth(init: RequestInit): Promise<Response> | null {
  if (typeof window === "undefined" || typeof window.fetch !== "function") {
    return null;
  }
  return window.fetch(HEALTH_PROBE_PATH, init);
}

function clearProbeTimer(state: ProbeState): void {
  if (state.timer !== null) {
    globalThis.clearTimeout(state.timer);
    state.timer = null;
  }
}

function cancelProbeState(state: ProbeState): void {
  state.generation += 1;
  clearProbeTimer(state);
  const controller = state.controller;
  state.controller = null;
  if (controller !== null && !controller.signal.aborted) {
    controller.abort();
  }
}

function runProbeAttempt(
  state: ProbeState,
  options: HostReachabilityProbeOptions | undefined,
  onVerdict: (verdict: HostReachabilityVerdict) => void,
): void {
  cancelProbeState(state);
  if (isNavigatorOffline()) {
    onVerdict("unreachable");
    return;
  }
  const generation = state.generation;
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const init: RequestInit =
    controller === null ? { cache: "no-store" } : { cache: "no-store", signal: controller.signal };
  const pending = options?.fetchHealth !== undefined ? options.fetchHealth(init) : defaultFetchHealth(init);
  if (pending === null) {
    onVerdict("indeterminate");
    return;
  }
  let timedOut = false;
  let settled = false;
  state.controller = controller;
  const finish = (verdict: HostReachabilityVerdict): void => {
    if (settled || state.generation !== generation) return;
    settled = true;
    clearProbeTimer(state);
    state.controller = null;
    onVerdict(verdict);
  };
  state.timer = globalThis.setTimeout(() => {
    state.timer = null;
    timedOut = true;
    if (controller !== null && !controller.signal.aborted) controller.abort();
    finish(isNavigatorOffline() ? "unreachable" : "indeterminate");
  }, options?.timeoutMs ?? HEALTH_PROBE_TIMEOUT_MS);
  pending.then(
    () => { finish("reachable"); },
    (err: unknown) => {
      const aborted = controller !== null && controller.signal.aborted;
      const unreachable = isNavigatorOffline() || (!timedOut && !aborted && isFetchNetworkError(err));
      finish(unreachable ? "unreachable" : "indeterminate");
    },
  );
}

export function createHostReachabilityProbe(
  options?: HostReachabilityProbeOptions,
): HostReachabilityProbe {
  const state: ProbeState = { generation: 0, timer: null, controller: null };
  return {
    start: (onVerdict) => { runProbeAttempt(state, options, onVerdict); },
    cancel: () => { cancelProbeState(state); },
  };
}
