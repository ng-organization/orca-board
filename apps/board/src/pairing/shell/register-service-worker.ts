import serviceWorkerScriptUrl from "./service-worker.ts?worker&url";

interface ServiceWorkerStateTargetLike {
  readonly state?: string;
  addEventListener?(type: "statechange", listener: () => void): void;
  removeEventListener?(type: "statechange", listener: () => void): void;
}

interface ServiceWorkerRegistrationLike {
  readonly installing?: ServiceWorkerStateTargetLike | null;
  readonly waiting?: ServiceWorkerStateTargetLike | null;
  readonly active?: ServiceWorkerStateTargetLike | null;
}

export interface ServiceWorkerContainerLike {
  readonly controller?: unknown;
  register(
    scriptURL: string,
    options?: { readonly scope?: string },
  ): Promise<unknown>;
  addEventListener?(type: "controllerchange", listener: () => void): void;
  removeEventListener?(type: "controllerchange", listener: () => void): void;
}

export type ServiceWorkerRegistrationOutcome =
  | { readonly ok: true; readonly scriptUrl: string }
  | { readonly ok: false; readonly reason: string };

interface InternalRegistrationResult {
  readonly outcome: ServiceWorkerRegistrationOutcome;
  readonly registration: unknown;
}

const DEFAULT_TAKEOVER_TIMEOUT_MS = 15_000;

let lastRegistrationOutcome: ServiceWorkerRegistrationOutcome | null = null;
let defaultInFlightRegistration: Promise<InternalRegistrationResult> | null =
  null;

function recordFailureOutcome(err: unknown): ServiceWorkerRegistrationOutcome {
  const failed: ServiceWorkerRegistrationOutcome = {
    ok: false,
    reason: err instanceof Error ? err.message : String(err),
  };
  lastRegistrationOutcome = failed;
  return failed;
}

function resolveDefaultContainer(): ServiceWorkerContainerLike | null {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
    return null;
  }
  const container = navigator.serviceWorker;
  return typeof container.register === "function" ? container : null;
}

function isRegistrationLike(
  value: unknown,
): value is ServiceWorkerRegistrationLike {
  return typeof value === "object" && value !== null;
}

async function runRegistrationInternal(options?: {
  readonly container?: ServiceWorkerContainerLike | null;
  readonly scriptUrl?: string;
}): Promise<InternalRegistrationResult> {
  const container =
    options?.container !== undefined
      ? options.container
      : resolveDefaultContainer();
  if (container === null) {
    const unsupported: ServiceWorkerRegistrationOutcome = {
      ok: false,
      reason: "service_worker_unsupported",
    };
    lastRegistrationOutcome = unsupported;
    return { outcome: unsupported, registration: null };
  }
  const scriptUrl = options?.scriptUrl ?? serviceWorkerScriptUrl;
  try {
    const registration = await container.register(scriptUrl, { scope: "/" });
    const succeeded: ServiceWorkerRegistrationOutcome = { ok: true, scriptUrl };
    lastRegistrationOutcome = succeeded;
    return { outcome: succeeded, registration };
  } catch (err: unknown) {
    return { outcome: recordFailureOutcome(err), registration: null };
  }
}

function trackDefaultRegistration(): Promise<InternalRegistrationResult> {
  if (defaultInFlightRegistration !== null) {
    return defaultInFlightRegistration;
  }
  const run = runRegistrationInternal().finally(() => {
    if (defaultInFlightRegistration === run) {
      defaultInFlightRegistration = null;
    }
  });
  defaultInFlightRegistration = run;
  return run;
}

export async function registerBoardServiceWorker(options?: {
  readonly container?: ServiceWorkerContainerLike | null;
  readonly scriptUrl?: string;
}): Promise<ServiceWorkerRegistrationOutcome> {
  const res = await runRegistrationInternal(options);
  return res.outcome;
}

export function startBoardServiceWorkerRegistration(): void {
  trackDefaultRegistration().catch((err: unknown) => {
    recordFailureOutcome(err);
  });
}

export function getLastServiceWorkerRegistrationOutcome(): ServiceWorkerRegistrationOutcome | null {
  return lastRegistrationOutcome;
}

function ensureRegistrationPromise(options?: {
  readonly container?: ServiceWorkerContainerLike | null;
  readonly scriptUrl?: string;
}): Promise<InternalRegistrationResult> {
  const usesDefault =
    options?.container === undefined && options?.scriptUrl === undefined;
  return usesDefault ? trackDefaultRegistration() : runRegistrationInternal(options);
}

function watchRedundantWorker(
  registration: unknown,
  container: ServiceWorkerContainerLike,
  onSettle: () => void,
): () => void {
  if (!isRegistrationLike(registration)) return () => undefined;
  const candidate = registration.installing ?? registration.waiting ?? null;
  if (candidate === null || typeof candidate.addEventListener !== "function") {
    if (registration.active === null && candidate === null && container.controller === null) {
      onSettle();
    }
    return () => undefined;
  }
  const onStateChange = (): void => {
    if (container.controller !== null || candidate.state === "redundant") onSettle();
  };
  if (candidate.state === "redundant") {
    onSettle();
    return () => undefined;
  }
  candidate.addEventListener("statechange", onStateChange);
  return () => { candidate.removeEventListener?.("statechange", onStateChange); };
}

function awaitRegistrationOrAbort(
  regPromise: Promise<InternalRegistrationResult>,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (signal === undefined) return regPromise.then(() => undefined);
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = (): void => { resolve(); };
    signal.addEventListener("abort", onAbort, { once: true });
    regPromise
      .catch((err: unknown) => { recordFailureOutcome(err); })
      .finally(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      });
  });
}

function tryAttachControllerListener(
  addListener: (type: "controllerchange", listener: () => void) => void,
  listener: () => void,
): ServiceWorkerRegistrationOutcome | null {
  try {
    addListener("controllerchange", listener);
    return null;
  } catch (err: unknown) {
    return recordFailureOutcome(err);
  }
}

function awaitControllerChange(params: {
  readonly container: ServiceWorkerContainerLike;
  readonly addListener: (type: "controllerchange", listener: () => void) => void;
  readonly startRegistration: () => Promise<InternalRegistrationResult>;
  readonly timeoutMs: number;
  readonly signal: AbortSignal | undefined;
}): Promise<void> {
  const { container, addListener, startRegistration, timeoutMs, signal } = params;
  return new Promise<void>((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    let settled = false;
    let detachWorker = (): void => undefined;
    const onControllerChange = (): void => {
      if (container.controller !== null) finish();
    };
    const onAbort = (): void => { finish(); };
    const finish = (): void => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      container.removeEventListener?.("controllerchange", onControllerChange);
      detachWorker();
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = globalThis.setTimeout(finish, timeoutMs);
    const attachFailure = tryAttachControllerListener(addListener, onControllerChange);
    if (attachFailure !== null || container.controller !== null) {
      finish();
      return;
    }
    startRegistration()
      .then((res) => {
        if (settled) return;
        if (container.controller !== null || !res.outcome.ok) finish();
        else detachWorker = watchRedundantWorker(res.registration, container, finish);
      })
      .catch((err: unknown) => {
        recordFailureOutcome(err);
        finish();
      });
  });
}

export function waitForServiceWorkerTakeover(options?: {
  readonly container?: ServiceWorkerContainerLike | null;
  readonly scriptUrl?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<void> {
  if (options?.signal?.aborted === true) {
    return Promise.resolve();
  }
  const container =
    options?.container !== undefined ? options.container : resolveDefaultContainer();
  if (container === null || !("controller" in container) || container.controller !== null) {
    return Promise.resolve();
  }
  if (typeof container.addEventListener !== "function") {
    return awaitRegistrationOrAbort(ensureRegistrationPromise(options), options?.signal);
  }
  return awaitControllerChange({
    container,
    addListener: container.addEventListener.bind(container),
    startRegistration: () => ensureRegistrationPromise(options),
    timeoutMs: options?.timeoutMs ?? DEFAULT_TAKEOVER_TIMEOUT_MS,
    signal: options?.signal,
  });
}
