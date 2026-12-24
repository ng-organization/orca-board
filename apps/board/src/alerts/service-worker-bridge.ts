import {
  LEGACY_SERVICE_WORKER_VERSION, SwVersionReplyMessageSchema, UNSUPPORTED_SERVICE_WORKER_VERSION,
  buildSwStandaloneMessage, buildSwUnsentDraftMessage, buildSwVersionQueryMessage,
} from "./service-worker-alert-cache.ts";

const SW_VERSION_HANDSHAKE_TIMEOUT_MS = 400;

interface WorkerMessageTargetLike {
  postMessage(message: unknown, transfer?: readonly MessagePort[]): void;
}
interface ServiceWorkerContainerEventLike {
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
}
type BridgeOutcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };

interface CachedVersionEntry { readonly controller: unknown; readonly swVersion: string }
interface ActiveVersionQuery { readonly promise: Promise<string>; retain(): () => void; retarget(): void }
interface ContainerVersionState {
  generation: number;
  cached: CachedVersionEntry | null;
  activeQuery: ActiveVersionQuery | null;
  watchingController: boolean;
}

const versionStateByContainer = new WeakMap<object, ContainerVersionState>();
const fallbackWorkerByContainer = new WeakMap<object, WorkerMessageTargetLike>();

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

async function tryResolveFallbackWorkerTarget(sw: object): Promise<BridgeOutcome<WorkerMessageTargetLike | null>> {
  try {
    const getReg: unknown = Reflect.get(sw, "getRegistration");
    if (typeof getReg === "function") {
      const fromReg = extractWorkerFromRegistration(await Promise.resolve(Reflect.apply(getReg, sw, [])));
      if (fromReg !== null) {
        fallbackWorkerByContainer.set(sw, fromReg);
        return { ok: true, value: fromReg };
      }
    }
    const ready: unknown = Reflect.get(sw, "ready");
    if (ready !== undefined && ready !== null) {
      const fromReady = extractWorkerFromRegistration(await Promise.resolve(ready));
      if (fromReady !== null) fallbackWorkerByContainer.set(sw, fromReady);
      return { ok: true, value: fromReady };
    }
    return { ok: true, value: null };
  } catch (err: unknown) {
    return { ok: false, reason: formatBridgeReason(err) };
  }
}

function tryPostSyncMessage(
  target: WorkerMessageTargetLike, message: unknown, transfer?: readonly MessagePort[],
): BridgeOutcome<true> {
  try {
    if (transfer !== undefined && transfer.length > 0) target.postMessage(message, transfer);
    else target.postMessage(message);
    return { ok: true, value: true };
  } catch (err: unknown) {
    return { ok: false, reason: formatBridgeReason(err) };
  }
}

export function warmBoardServiceWorkerTarget(): void {
  const sw = resolveServiceWorkerContainer();
  if (sw === null || isWorkerMessageTarget(Reflect.get(sw, "controller"))) return;
  tryResolveFallbackWorkerTarget(sw).catch((err: unknown) => ({ ok: false as const, reason: formatBridgeReason(err) }));
}

export function postToBoardServiceWorker(
  message: unknown,
  transfer?: readonly MessagePort[],
  isStale?: () => boolean,
): void {
  const sw = resolveServiceWorkerContainer();
  if (sw === null) return;
  const controller: unknown = Reflect.get(sw, "controller");
  if (isWorkerMessageTarget(controller)) {
    tryPostSyncMessage(controller, message, transfer);
    return;
  }
  const cachedFallback = fallbackWorkerByContainer.get(sw);
  if (cachedFallback !== undefined) {
    tryPostSyncMessage(cachedFallback, message, transfer);
    return;
  }
  tryResolveFallbackWorkerTarget(sw)
    .then((outcome) => {
      if (isStale?.() === true) return;
      if (outcome.ok && outcome.value !== null) tryPostSyncMessage(outcome.value, message, transfer);
    })
    .catch((err: unknown) => ({ ok: false as const, reason: formatBridgeReason(err) }));
}

export function subscribeServiceWorkerMessages(onMessage: (data: unknown) => void): () => void {
  const sw = resolveServiceWorkerContainer();
  if (sw === null || !isContainerEventTarget(sw)) return () => undefined;
  const handler = (event: Event): void => { onMessage(Reflect.get(event, "data")); };
  sw.addEventListener("message", handler);
  return () => { sw.removeEventListener("message", handler); };
}

function readIsIosStandalone(): boolean {
  return typeof navigator !== "undefined" && Reflect.get(navigator, "standalone") === true;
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
    fallbackWorkerByContainer.delete(sw);
    onChange();
  };
  sw.addEventListener("controllerchange", handler);
  return () => { sw.removeEventListener("controllerchange", handler); };
}

function getContainerVersionState(sw: object): ContainerVersionState {
  let state = versionStateByContainer.get(sw);
  if (state === undefined) {
    state = { generation: 0, cached: null, activeQuery: null, watchingController: false };
    versionStateByContainer.set(sw, state);
  }
  if (!state.watchingController && isContainerEventTarget(sw)) {
    const targetState = state;
    sw.addEventListener("controllerchange", () => {
      targetState.generation += 1;
      targetState.cached = null;
      targetState.activeQuery?.retarget();
    });
    state.watchingController = true;
  }
  return state;
}

function readConfirmedVersion(sw: object, state: ContainerVersionState): string | null {
  if (state.cached === null) return null;
  return state.cached.controller === Reflect.get(sw, "controller") ? state.cached.swVersion : null;
}

function createVersionReplyChannel(onReply: (swVersion: string) => void): MessageChannel | null {
  if (typeof MessageChannel !== "function") return null;
  const channel = new MessageChannel();
  channel.port1.addEventListener("message", (event: MessageEvent<unknown>) => {
    const parsed = SwVersionReplyMessageSchema.safeParse(event.data);
    if (parsed.success) onReply(parsed.data.swVersion);
  });
  channel.port1.start();
  return channel;
}

function closeReplyChannel(channel: MessageChannel | null): void {
  if (channel === null) return;
  channel.port1.close();
  channel.port2.close();
}

function createRefCounter(onZero: () => void): () => () => void {
  let refCount = 0;
  return () => {
    refCount += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      refCount = Math.max(0, refCount - 1);
      if (refCount === 0) onZero();
    };
  };
}

function createActiveVersionQuery(sw: object, state: ContainerVersionState): ActiveVersionQuery {
  let settled = false;
  let attemptId = 0;
  let timerId: ReturnType<typeof globalThis.setTimeout> | null = null;
  let channel: MessageChannel | null = null;
  let resolvePromise: (swVersion: string) => void = () => undefined;

  const clearTimer = (): void => {
    if (timerId !== null) { globalThis.clearTimeout(timerId); timerId = null; }
  };
  const onContainerMessage = (event: Event): void => {
    const parsed = SwVersionReplyMessageSchema.safeParse(Reflect.get(event, "data"));
    if (parsed.success) settle(parsed.data.swVersion, true);
  };
  const settle = (swVersion: string, cacheResult: boolean): void => {
    if (settled) return;
    settled = true;
    if (cacheResult) state.cached = { controller: Reflect.get(sw, "controller"), swVersion };
    clearTimer();
    closeReplyChannel(channel);
    channel = null;
    if (isContainerEventTarget(sw)) sw.removeEventListener("message", onContainerMessage);
    if (state.activeQuery === handle) state.activeQuery = null;
    resolvePromise(swVersion);
  };
  const sendAttempt = (): void => {
    if (settled) return;
    attemptId += 1;
    const currentAttempt = attemptId;
    clearTimer();
    closeReplyChannel(channel);
    channel = createVersionReplyChannel((ver) => { if (currentAttempt === attemptId) settle(ver, true); });
    timerId = globalThis.setTimeout(() => {
      if (currentAttempt === attemptId) settle(LEGACY_SERVICE_WORKER_VERSION, true);
    }, SW_VERSION_HANDSHAKE_TIMEOUT_MS);
    postToBoardServiceWorker(buildSwVersionQueryMessage(), channel !== null ? [channel.port2] : undefined, () => settled || currentAttempt !== attemptId);
  };

  const promise = new Promise<string>((resolve) => { resolvePromise = resolve; });
  if (isContainerEventTarget(sw)) sw.addEventListener("message", onContainerMessage);
  const handle: ActiveVersionQuery = {
    promise,
    retain: createRefCounter(() => { settle(LEGACY_SERVICE_WORKER_VERSION, false); }),
    retarget: sendAttempt,
  };
  state.activeQuery = handle;
  sendAttempt();
  return handle;
}

function acquireVersionQuery(sw: object, state: ContainerVersionState): ActiveVersionQuery {
  return state.activeQuery ?? createActiveVersionQuery(sw, state);
}

export function observeServiceWorkerVersion(onVersion: (swVersion: string) => void): () => void {
  const sw = resolveServiceWorkerContainer();
  if (sw === null) { onVersion(UNSUPPORTED_SERVICE_WORKER_VERSION); return () => undefined; }
  const state = getContainerVersionState(sw);
  const existing = readConfirmedVersion(sw, state);
  if (!isContainerEventTarget(sw)) {
    onVersion(existing ?? LEGACY_SERVICE_WORKER_VERSION);
    return () => undefined;
  }
  let disposed = false;
  let releaseCurrentQuery = (): void => undefined;

  const requestCurrentVersion = (): void => {
    const cached = readConfirmedVersion(sw, state);
    if (cached !== null) {
      releaseCurrentQuery();
      releaseCurrentQuery = () => undefined;
      onVersion(cached);
      return;
    }
    const genAtStart = state.generation;
    const query = acquireVersionQuery(sw, state);
    const releaseNext = query.retain();
    releaseCurrentQuery();
    releaseCurrentQuery = releaseNext;
    query.promise
      .then((swVersion) => { if (!disposed && state.generation === genAtStart) onVersion(swVersion); })
      .catch((err: unknown) => ({ ok: false as const, reason: formatBridgeReason(err) }));
  };

  const handleMessage = (event: Event): void => {
    const parsed = SwVersionReplyMessageSchema.safeParse(Reflect.get(event, "data"));
    if (!parsed.success || disposed) return;
    state.cached = { controller: Reflect.get(sw, "controller"), swVersion: parsed.data.swVersion };
    onVersion(parsed.data.swVersion);
  };
  const handleControllerChange = (): void => { if (!disposed) requestCurrentVersion(); };

  sw.addEventListener("message", handleMessage);
  sw.addEventListener("controllerchange", handleControllerChange);
  if (existing !== null) onVersion(existing);
  else requestCurrentVersion();

  return () => {
    disposed = true;
    releaseCurrentQuery();
    releaseCurrentQuery = () => undefined;
    sw.removeEventListener("message", handleMessage);
    sw.removeEventListener("controllerchange", handleControllerChange);
  };
}

export async function resolveServiceWorkerVersionForReport(): Promise<string> {
  const sw = resolveServiceWorkerContainer();
  if (sw === null) return UNSUPPORTED_SERVICE_WORKER_VERSION;
  const state = getContainerVersionState(sw);
  const existing = readConfirmedVersion(sw, state);
  if (existing !== null) return existing;
  if (!isContainerEventTarget(sw)) return LEGACY_SERVICE_WORKER_VERSION;
  const query = acquireVersionQuery(sw, state);
  const release = query.retain();
  try { return await query.promise; } finally { release(); }
}
