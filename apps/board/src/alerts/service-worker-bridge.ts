import {
  LEGACY_SERVICE_WORKER_VERSION,
  SwVersionReplyMessageSchema,
  UNSUPPORTED_SERVICE_WORKER_VERSION,
  buildSwStandaloneMessage,
  buildSwUnsentDraftMessage,
  buildSwVersionQueryMessage,
} from "./service-worker-alert-cache.ts";

interface WorkerMessageTargetLike {
  postMessage(message: unknown): void;
}

interface ServiceWorkerContainerEventLike {
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
}

type BridgeOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

const confirmedVersionByContainer = new WeakMap<object, string>();

function isObjectRecord(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function formatBridgeReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isWorkerMessageTarget(value: unknown): value is WorkerMessageTargetLike {
  return isObjectRecord(value) && typeof Reflect.get(value, "postMessage") === "function";
}

function isContainerEventTarget(value: unknown): value is ServiceWorkerContainerEventLike {
  return (
    isObjectRecord(value) &&
    typeof Reflect.get(value, "addEventListener") === "function" &&
    typeof Reflect.get(value, "removeEventListener") === "function"
  );
}

function resolveServiceWorkerContainer(): object | null {
  if (typeof navigator === "undefined") return null;
  const sw: unknown = Reflect.get(navigator, "serviceWorker");
  return isObjectRecord(sw) ? sw : null;
}

function extractWorkerFromRegistration(registration: unknown): WorkerMessageTargetLike | null {
  if (!isObjectRecord(registration)) return null;
  for (const key of ["active", "waiting", "installing"] as const) {
    const candidate: unknown = Reflect.get(registration, key);
    if (isWorkerMessageTarget(candidate)) return candidate;
  }
  return null;
}

async function tryResolveFallbackWorkerTarget(
  sw: object,
): Promise<BridgeOutcome<WorkerMessageTargetLike | null>> {
  try {
    const getReg: unknown = Reflect.get(sw, "getRegistration");
    if (typeof getReg === "function") {
      const fromReg = extractWorkerFromRegistration(await Promise.resolve(Reflect.apply(getReg, sw, [])));
      if (fromReg !== null) return { ok: true, value: fromReg };
    }
    const ready: unknown = Reflect.get(sw, "ready");
    if (ready !== undefined && ready !== null) {
      return { ok: true, value: extractWorkerFromRegistration(await Promise.resolve(ready)) };
    }
    return { ok: true, value: null };
  } catch (err: unknown) {
    return { ok: false, reason: formatBridgeReason(err) };
  }
}

function tryPostSyncMessage(target: WorkerMessageTargetLike, message: unknown): BridgeOutcome<true> {
  try {
    target.postMessage(message);
    return { ok: true, value: true };
  } catch (err: unknown) {
    return { ok: false, reason: formatBridgeReason(err) };
  }
}

function postToBoardServiceWorker(message: unknown): void {
  const sw = resolveServiceWorkerContainer();
  if (sw === null) return;
  const controller: unknown = Reflect.get(sw, "controller");
  if (isWorkerMessageTarget(controller)) {
    tryPostSyncMessage(controller, message);
    return;
  }
  tryResolveFallbackWorkerTarget(sw)
    .then((outcome) => {
      if (outcome.ok && outcome.value !== null) {
        tryPostSyncMessage(outcome.value, message);
      }
    })
    .catch((err: unknown) => ({ ok: false as const, reason: formatBridgeReason(err) }));
}

function readIsIosStandalone(): boolean {
  if (typeof navigator === "undefined") return false;
  return Reflect.get(navigator, "standalone") === true;
}

export function syncStandaloneModeToServiceWorker(): void {
  postToBoardServiceWorker(buildSwStandaloneMessage(readIsIosStandalone()));
}

export function postUnsentDraftFlagToServiceWorker(hasUnsentDraft: boolean): void {
  postToBoardServiceWorker(buildSwUnsentDraftMessage(hasUnsentDraft));
}

export function subscribeServiceWorkerControllerChange(onChange: () => void): () => void {
  const sw = resolveServiceWorkerContainer();
  if (sw === null || !isContainerEventTarget(sw)) return () => undefined;
  const handler = (): void => {
    onChange();
  };
  sw.addEventListener("controllerchange", handler);
  return () => {
    sw.removeEventListener("controllerchange", handler);
  };
}

export function readInitialServiceWorkerVersion(): string {
  const sw = resolveServiceWorkerContainer();
  if (sw === null) return UNSUPPORTED_SERVICE_WORKER_VERSION;
  return confirmedVersionByContainer.get(sw) ?? LEGACY_SERVICE_WORKER_VERSION;
}

export function observeServiceWorkerVersion(
  onVersion: (swVersion: string) => void,
): () => void {
  const sw = resolveServiceWorkerContainer();
  if (sw === null) {
    onVersion(UNSUPPORTED_SERVICE_WORKER_VERSION);
    return () => undefined;
  }
  if (!isContainerEventTarget(sw)) {
    onVersion(confirmedVersionByContainer.get(sw) ?? LEGACY_SERVICE_WORKER_VERSION);
    return () => undefined;
  }
  const handleMessage = (event: Event): void => {
    const parsed = SwVersionReplyMessageSchema.safeParse(Reflect.get(event, "data"));
    if (!parsed.success) return;
    confirmedVersionByContainer.set(sw, parsed.data.swVersion);
    onVersion(parsed.data.swVersion);
  };
  const handleControllerChange = (): void => {
    postToBoardServiceWorker(buildSwVersionQueryMessage());
  };
  sw.addEventListener("message", handleMessage);
  sw.addEventListener("controllerchange", handleControllerChange);
  const existing = confirmedVersionByContainer.get(sw);
  if (existing !== undefined) {
    onVersion(existing);
  }
  postToBoardServiceWorker(buildSwVersionQueryMessage());
  return () => {
    sw.removeEventListener("message", handleMessage);
    sw.removeEventListener("controllerchange", handleControllerChange);
  };
}

export async function resolveServiceWorkerVersionForReport(): Promise<string> {
  const sw = resolveServiceWorkerContainer();
  if (sw === null) return UNSUPPORTED_SERVICE_WORKER_VERSION;
  const existing = confirmedVersionByContainer.get(sw);
  if (existing !== undefined) return existing;
  if (!isContainerEventTarget(sw)) return LEGACY_SERVICE_WORKER_VERSION;
  const handleMessage = (event: Event): void => {
    const parsed = SwVersionReplyMessageSchema.safeParse(Reflect.get(event, "data"));
    if (!parsed.success) return;
    confirmedVersionByContainer.set(sw, parsed.data.swVersion);
  };
  sw.addEventListener("message", handleMessage);
  try {
    postToBoardServiceWorker(buildSwVersionQueryMessage());
    await Promise.resolve();
    await Promise.resolve();
  } finally {
    sw.removeEventListener("message", handleMessage);
  }
  return confirmedVersionByContainer.get(sw) ?? LEGACY_SERVICE_WORKER_VERSION;
}
