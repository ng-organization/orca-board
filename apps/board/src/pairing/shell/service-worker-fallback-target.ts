import { reportBackgroundFailure } from "../../shared/errors/report-background-failure.ts";

export interface WorkerMessageTargetLike {
  postMessage(message: unknown, transfer?: readonly MessagePort[]): void;
}

type BridgeOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

const fallbackWorkerByContainer = new WeakMap<object, WorkerMessageTargetLike>();
const watchedWorkerTargets = new WeakSet<object>();

function toBridgeFailure(err: unknown): { readonly ok: false; readonly reason: string } {
  return {
    ok: false,
    reason: err instanceof Error ? err.message : String(err),
  };
}

export function isWorkerMessageTarget(value: unknown): value is WorkerMessageTargetLike {
  return typeof value === "object" && value !== null && typeof Reflect.get(value, "postMessage") === "function";
}

function isActiveWorkerState(worker: WorkerMessageTargetLike): boolean {
  const rawState: unknown = Reflect.get(worker, "state");
  return rawState === undefined || rawState === "activated" || rawState === "activating";
}

function extractActiveWorkerFromRegistration(registration: unknown): WorkerMessageTargetLike | null {
  if (typeof registration !== "object" || registration === null) return null;
  const candidate: unknown = Reflect.get(registration, "active");
  return isWorkerMessageTarget(candidate) && isActiveWorkerState(candidate) ? candidate : null;
}

function cacheFallbackWorker(sw: object, worker: WorkerMessageTargetLike): void {
  if (!isActiveWorkerState(worker)) return;
  fallbackWorkerByContainer.set(sw, worker);
  if (watchedWorkerTargets.has(worker)) return;
  const addListener: unknown = Reflect.get(worker, "addEventListener");
  if (typeof addListener !== "function") return;
  watchedWorkerTargets.add(worker);
  Reflect.apply(addListener, worker, [
    "statechange",
    () => {
      if (fallbackWorkerByContainer.get(sw) === worker && !isActiveWorkerState(worker)) {
        fallbackWorkerByContainer.delete(sw);
        warmFallbackServiceWorkerTarget(sw);
      }
    },
  ]);
}

function watchPendingRegistrationWorkers(sw: object, registration: unknown): void {
  if (typeof registration !== "object" || registration === null) return;
  for (const key of ["installing", "waiting"] as const) {
    const candidate: unknown = Reflect.get(registration, key);
    if (typeof candidate !== "object" || candidate === null || watchedWorkerTargets.has(candidate)) continue;
    const addListener: unknown = Reflect.get(candidate, "addEventListener");
    if (typeof addListener !== "function") continue;
    watchedWorkerTargets.add(candidate);
    Reflect.apply(addListener, candidate, [
      "statechange",
      () => {
        const nextActive = extractActiveWorkerFromRegistration(registration);
        if (nextActive !== null) cacheFallbackWorker(sw, nextActive);
      },
    ]);
  }
}

async function tryResolveFallbackWorkerTarget(sw: object): Promise<BridgeOutcome<WorkerMessageTargetLike | null>> {
  try {
    const getReg: unknown = Reflect.get(sw, "getRegistration");
    if (typeof getReg === "function") {
      const registration: unknown = await Promise.resolve(Reflect.apply(getReg, sw, []));
      const fromReg = extractActiveWorkerFromRegistration(registration);
      if (fromReg !== null) {
        cacheFallbackWorker(sw, fromReg);
        return { ok: true, value: fromReg };
      }
      watchPendingRegistrationWorkers(sw, registration);
    }
    const ready: unknown = Reflect.get(sw, "ready");
    if (ready !== undefined && ready !== null) {
      const fromReady = extractActiveWorkerFromRegistration(await Promise.resolve(ready));
      if (fromReady !== null) cacheFallbackWorker(sw, fromReady);
      return { ok: true, value: fromReady };
    }
    return { ok: true, value: null };
  } catch (err: unknown) {
    return toBridgeFailure(err);
  }
}

function tryPostSyncMessage(
  target: WorkerMessageTargetLike,
  message: unknown,
  transfer?: readonly MessagePort[],
): BridgeOutcome<true> {
  try {
    if (transfer !== undefined && transfer.length > 0) target.postMessage(message, transfer);
    else target.postMessage(message);
    return { ok: true, value: true };
  } catch (err: unknown) {
    return toBridgeFailure(err);
  }
}

export function clearFallbackServiceWorkerTarget(sw: object): void {
  fallbackWorkerByContainer.delete(sw);
}

function postAndReport(
  target: WorkerMessageTargetLike,
  message: unknown,
  transfer?: readonly MessagePort[],
): void {
  const outcome = tryPostSyncMessage(target, message, transfer);
  if (!outcome.ok) {
    reportBackgroundFailure("sw_message_post", null, "post_message_error");
  }
}

export function warmFallbackServiceWorkerTarget(sw: object): void {
  if (isWorkerMessageTarget(Reflect.get(sw, "controller"))) return;
  const cached = fallbackWorkerByContainer.get(sw);
  if (cached !== undefined) {
    if (isActiveWorkerState(cached)) return;
    fallbackWorkerByContainer.delete(sw);
  }
  tryResolveFallbackWorkerTarget(sw)
    .then((outcome) => {
      if (!outcome.ok) {
        reportBackgroundFailure("sw_target_warm", null, "post_message_error");
      }
    })
    .catch((err: unknown) => {
      reportBackgroundFailure("sw_target_warm", err, "post_message_error");
    });
}

export function postToFallbackOrControllerTarget(
  sw: object,
  message: unknown,
  transfer?: readonly MessagePort[],
  isStale?: () => boolean,
): void {
  const controller: unknown = Reflect.get(sw, "controller");
  if (isWorkerMessageTarget(controller)) {
    postAndReport(controller, message, transfer);
    return;
  }
  const cachedFallback = fallbackWorkerByContainer.get(sw);
  if (cachedFallback !== undefined) {
    if (isActiveWorkerState(cachedFallback)) {
      postAndReport(cachedFallback, message, transfer);
      return;
    }
    fallbackWorkerByContainer.delete(sw);
  }
  tryResolveFallbackWorkerTarget(sw)
    .then((outcome) => {
      if (isStale?.() === true) return;
      const liveController: unknown = Reflect.get(sw, "controller");
      if (isWorkerMessageTarget(liveController)) {
        postAndReport(liveController, message, transfer);
        return;
      }
      if (!outcome.ok) {
        reportBackgroundFailure("sw_message_post", null, "post_message_error");
        return;
      }
      if (outcome.value !== null && isActiveWorkerState(outcome.value)) {
        postAndReport(outcome.value, message, transfer);
      }
    })
    .catch((err: unknown) => {
      reportBackgroundFailure("sw_message_post", err, "post_message_error");
    });
}
