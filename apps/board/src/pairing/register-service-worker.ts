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
    const failed: ServiceWorkerRegistrationOutcome = {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
    lastRegistrationOutcome = failed;
    return { outcome: failed, registration: null };
  }
}

export async function registerBoardServiceWorker(options?: {
  readonly container?: ServiceWorkerContainerLike | null;
  readonly scriptUrl?: string;
}): Promise<ServiceWorkerRegistrationOutcome> {
  const res = await runRegistrationInternal(options);
  return res.outcome;
}

export function startBoardServiceWorkerRegistration(): void {
  const run = runRegistrationInternal();
  defaultInFlightRegistration = run;
  run.catch((err: unknown) => {
    lastRegistrationOutcome = {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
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
  if (usesDefault && defaultInFlightRegistration !== null) {
    return defaultInFlightRegistration;
  }
  const started = runRegistrationInternal(options);
  if (usesDefault) {
    defaultInFlightRegistration = started;
  }
  return started;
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

function awaitControllerChange(
  container: ServiceWorkerContainerLike,
  addListener: (type: "controllerchange", listener: () => void) => void,
  regPromise: Promise<InternalRegistrationResult>,
  timeoutMs: number,
): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    let detachWorker = (): void => undefined;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      container.removeEventListener?.("controllerchange", onControllerChange);
      detachWorker();
      resolve();
    };
    const onControllerChange = (): void => {
      if (container.controller !== null) finish();
    };
    const timer = globalThis.setTimeout(finish, timeoutMs);
    addListener("controllerchange", onControllerChange);
    if (container.controller !== null) {
      finish();
      return;
    }
    regPromise
      .then((res) => {
        if (settled) return;
        if (container.controller !== null || !res.outcome.ok) finish();
        else detachWorker = watchRedundantWorker(res.registration, container, finish);
      })
      .catch((err: unknown) => {
        lastRegistrationOutcome = { ok: false, reason: err instanceof Error ? err.message : String(err) };
        finish();
      });
  });
}

export function waitForServiceWorkerTakeover(options?: {
  readonly container?: ServiceWorkerContainerLike | null;
  readonly scriptUrl?: string;
  readonly timeoutMs?: number;
}): Promise<void> {
  const container =
    options?.container !== undefined ? options.container : resolveDefaultContainer();
  if (container === null || !("controller" in container) || container.controller !== null) {
    return Promise.resolve();
  }
  const regPromise = ensureRegistrationPromise(options);
  if (typeof container.addEventListener !== "function") {
    return regPromise.then(() => undefined);
  }
  return awaitControllerChange(
    container,
    container.addEventListener.bind(container),
    regPromise,
    options?.timeoutMs ?? DEFAULT_TAKEOVER_TIMEOUT_MS,
  );
}
