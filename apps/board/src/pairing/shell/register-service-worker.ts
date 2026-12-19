import { subscribeForegroundReturn } from "../../shared/api/foreground-wake.ts";

export const DEFAULT_SERVICE_WORKER_SCRIPT_URL = "/service-worker.js";

interface ServiceWorkerStateTargetLike {
  readonly state?: string;
  addEventListener?(type: "statechange", listener: () => void): void;
  removeEventListener?(type: "statechange", listener: () => void): void;
}

interface ServiceWorkerRegistrationLike {
  readonly installing?: ServiceWorkerStateTargetLike | null;
  readonly waiting?: ServiceWorkerStateTargetLike | null;
  readonly active?: ServiceWorkerStateTargetLike | null;
  update?(): unknown;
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
let activeForegroundSubscribers = 0;
let activeForegroundGeneration = 1;
let pendingForegroundAttachGeneration: number | null = null;
let activeForegroundRegistration: unknown = null;
let detachForegroundUpdate: (() => void) | null = null;

function failureReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function recordFailureOutcome(err: unknown): ServiceWorkerRegistrationOutcome {
  const failed: ServiceWorkerRegistrationOutcome = {
    ok: false,
    reason: failureReason(err),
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
  const scriptUrl = options?.scriptUrl ?? DEFAULT_SERVICE_WORKER_SCRIPT_URL;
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

type UpdateCheckOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

async function runRegistrationUpdateCheck(
  registration: unknown,
): Promise<UpdateCheckOutcome> {
  if (!isRegistrationLike(registration) || typeof registration.update !== "function") {
    return { ok: false, reason: "service_worker_update_unsupported" };
  }
  try {
    await registration.update();
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, reason: failureReason(err) };
  }
}

function detachForegroundListener(): void {
  const detach = detachForegroundUpdate;
  detachForegroundUpdate = null;
  detach?.();
}

function teardownForegroundUpdate(): void {
  activeForegroundGeneration += 1;
  pendingForegroundAttachGeneration = null;
  activeForegroundRegistration = null;
  detachForegroundListener();
}

function attachForegroundUpdate(registration: unknown): void {
  if (activeForegroundSubscribers === 0) return;
  if (activeForegroundRegistration === registration && detachForegroundUpdate !== null) return;
  detachForegroundListener();
  activeForegroundRegistration = registration;
  detachForegroundUpdate = subscribeForegroundReturn(() => {
    runRegistrationUpdateCheck(registration).catch((err: unknown) => failureReason(err));
  });
}

function ensureForegroundUpdateSubscription(): void {
  if (detachForegroundUpdate !== null || pendingForegroundAttachGeneration === activeForegroundGeneration) return;
  const generation = activeForegroundGeneration;
  pendingForegroundAttachGeneration = generation;
  trackDefaultRegistration()
    .then((res) => {
      if (generation === activeForegroundGeneration && activeForegroundSubscribers > 0 && res.outcome.ok) {
        attachForegroundUpdate(res.registration);
      }
    })
    .catch((err: unknown) => { recordFailureOutcome(err); })
    .finally(() => { if (pendingForegroundAttachGeneration === generation) pendingForegroundAttachGeneration = null; });
}

export function startBoardServiceWorkerRegistration(): () => void {
  activeForegroundSubscribers += 1;
  ensureForegroundUpdateSubscription();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeForegroundSubscribers = Math.max(0, activeForegroundSubscribers - 1);
    if (activeForegroundSubscribers === 0) teardownForegroundUpdate();
  };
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
