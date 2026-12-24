// 提醒测试共用：假 Service Worker 宿主、内存 CacheStorage 与真实 service-worker.ts 冷启动装载，只有这一份。
import { onTestFinished, vi } from "vitest";
import type { AlertDisplayOptions, AlertWindowClientLike, ServiceWorkerPushHost } from "../../alerts/service-worker-push.ts";
import { createFakeIndexedDb, type FakeIndexedDb, type IndexedDbDumpEntry } from "./board-alerts-data-test-fixture.ts";

export { createFakeIndexedDb, type FakeIndexedDb, type IndexedDbDumpEntry };
export const BOARD_ORIGIN = "https://board.example";

function cacheKeyOf(req: RequestInfo | URL, origin: string = BOARD_ORIGIN): string {
  const raw = typeof req === "string" ? req : req instanceof URL ? req.toString() : req.url;
  return new URL(raw, origin).toString();
}

class FakeMemoryCache implements Cache {
  private readonly entries = new Map<string, Response>();
  readonly origin: string;
  constructor(origin: string) { this.origin = origin; }

  match(req: RequestInfo | URL): Promise<Response | undefined> {
    return Promise.resolve(this.entries.get(cacheKeyOf(req, this.origin))?.clone());
  }
  matchAll(req?: RequestInfo | URL): Promise<readonly Response[]> {
    if (req !== undefined) {
      const single = this.entries.get(cacheKeyOf(req, this.origin));
      return Promise.resolve(single !== undefined ? [single.clone()] : []);
    }
    return Promise.resolve([...this.entries.values()].map((res) => res.clone()));
  }
  async add(req: RequestInfo | URL): Promise<void> { await this.put(req, new Response("ok")); }
  async addAll(reqs: Iterable<RequestInfo>): Promise<void> { for (const req of reqs) await this.add(req); }
  put(req: RequestInfo | URL, res: Response): Promise<void> {
    this.entries.set(cacheKeyOf(req, this.origin), res.clone());
    return Promise.resolve();
  }
  delete(req: RequestInfo | URL): Promise<boolean> {
    return Promise.resolve(this.entries.delete(cacheKeyOf(req, this.origin)));
  }
  keys(req?: RequestInfo | URL): Promise<readonly Request[]> {
    if (req !== undefined) {
      const key = cacheKeyOf(req, this.origin);
      return Promise.resolve(this.entries.has(key) ? [new Request(key)] : []);
    }
    return Promise.resolve([...this.entries.keys()].map((url) => new Request(url)));
  }
}

export class FakeCacheStorage implements CacheStorage {
  private readonly buckets = new Map<string, FakeMemoryCache>();
  private readonly origin: string;
  constructor(origin: string = BOARD_ORIGIN) { this.origin = origin; }

  async match(req: RequestInfo | URL, options?: MultiCacheQueryOptions): Promise<Response | undefined> {
    if (options?.cacheName !== undefined) return this.buckets.get(options.cacheName)?.match(req);
    for (const bucket of this.buckets.values()) {
      const found = await bucket.match(req);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  has(cacheName: string): Promise<boolean> { return Promise.resolve(this.buckets.has(cacheName)); }
  open(cacheName: string): Promise<Cache> {
    const existing = this.buckets.get(cacheName);
    if (existing !== undefined) return Promise.resolve(existing);
    const created = new FakeMemoryCache(this.origin);
    this.buckets.set(cacheName, created);
    return Promise.resolve(created);
  }
  delete(cacheName: string): Promise<boolean> { return Promise.resolve(this.buckets.delete(cacheName)); }
  keys(): Promise<string[]> { return Promise.resolve([...this.buckets.keys()]); }
}

export function createFakeCacheStorage(origin: string = BOARD_ORIGIN): FakeCacheStorage {
  return new FakeCacheStorage(origin);
}

export async function dumpCacheEntries(
  caches: CacheStorage,
): Promise<readonly { readonly bucket: string; readonly url: string; readonly headers: Readonly<Record<string, string>>; readonly text: string }[]> {
  const out: { readonly bucket: string; readonly url: string; readonly headers: Readonly<Record<string, string>>; readonly text: string }[] = [];
  for (const bucket of await caches.keys()) {
    const cache = await caches.open(bucket);
    for (const req of await cache.keys()) {
      const res = await cache.match(req);
      const headers: Record<string, string> = {};
      res?.headers.forEach((val, key) => { headers[key] = val; });
      out.push({ bucket, url: req.url, headers, text: res !== undefined ? await res.text() : "" });
    }
  }
  return out;
}

interface FakeWindowClient extends AlertWindowClientLike {
  readonly id: string;
  readonly type: "window";
  readonly messages: readonly unknown[];
  isFocused(): boolean;
}

export interface FakeServiceWorkerOptions {
  readonly origin?: string;
  readonly scriptPathname?: string;
  readonly windowUrls?: readonly string[];
  readonly badge?: "supported" | "missing" | "rejects";
  readonly focusFails?: boolean;
  readonly dropPostMessage?: boolean;
  readonly holdPostMessage?: boolean;
  readonly onWindowMessage?: (message: unknown) => void;
  readonly caches?: CacheStorage;
  readonly indexedDb?: FakeIndexedDb;
  readonly fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}

function createWindowClient(
  id: string, url: string, log: string[], heldMessages: unknown[],
  options: Pick<FakeServiceWorkerOptions, "focusFails" | "dropPostMessage" | "holdPostMessage" | "onWindowMessage">,
): FakeWindowClient {
  const messages: unknown[] = [];
  let focused = false;
  return {
    id, type: "window", url, messages, isFocused: () => focused,
    focus: () => {
      log.push("focus");
      if (options.focusFails === true) return Promise.reject(new DOMException("not allowed to focus", "InvalidAccessError"));
      focused = true;
      return Promise.resolve();
    },
    postMessage: (message) => {
      log.push("postMessage");
      if (options.dropPostMessage === true) return;
      if (options.holdPostMessage === true) { heldMessages.push(message); return; }
      messages.push(message);
      options.onWindowMessage?.(message);
    },
  };
}

export interface ShownAlertRecord { readonly title: string; readonly options: AlertDisplayOptions }

export interface FakeServiceWorker {
  readonly log: string[];
  readonly alerts: readonly ShownAlertRecord[];
  readonly openedUrls: readonly string[];
  readonly badgeCalls: readonly (number | "clear")[];
  readonly windows: readonly FakeWindowClient[];
  readonly caches: CacheStorage;
  readonly indexedDb: FakeIndexedDb;
  readonly scope: object;
  readonly host: ServiceWorkerPushHost;
  flushHeldPostMessages(): void;
}

export function createFakeServiceWorker(options: FakeServiceWorkerOptions = {}): FakeServiceWorker {
  const origin = options.origin ?? BOARD_ORIGIN;
  const caches = options.caches ?? createFakeCacheStorage(origin);
  const indexedDb = options.indexedDb ?? createFakeIndexedDb();
  const log: string[] = [];
  const alerts: ShownAlertRecord[] = [];
  const openedUrls: string[] = [];
  const badgeCalls: (number | "clear")[] = [];
  const heldMessages: unknown[] = [];
  const windows = (options.windowUrls ?? []).map((url, idx) => createWindowClient(`window-client-${String(idx + 1)}`, url, log, heldMessages, options));
  const badge = options.badge ?? "supported";
  const callBadge = (call: number | "clear"): Promise<void> => {
    badgeCalls.push(call);
    return badge === "rejects" ? Promise.reject(new Error("badge failed")) : Promise.resolve();
  };
  const scope = {
    location: { origin, pathname: options.scriptPathname ?? "/service-worker.js" },
    caches, indexedDB: indexedDb,
    registration: {
      showNotification: (title: string, display: AlertDisplayOptions): Promise<void> => {
        alerts.push({ title, options: display }); return Promise.resolve();
      },
    },
    clients: {
      claim: () => { log.push("claim"); return Promise.resolve(); },
      matchAll: (query?: { readonly type?: string; readonly includeUncontrolled?: boolean }): Promise<readonly FakeWindowClient[]> =>
        Promise.resolve(query?.includeUncontrolled === true && (query.type ?? "window") === "window" ? windows : []),
      openWindow: (url: string): Promise<null> => { log.push("openWindow"); openedUrls.push(url); return Promise.resolve(null); },
    },
    navigator: badge === "missing" ? {} : { setAppBadge: (count: number) => callBadge(count), clearAppBadge: () => callBadge("clear") },
  };
  const host: ServiceWorkerPushHost = Object.assign({
    origin, caches, indexedDB: indexedDb, showNotification: scope.registration.showNotification,
    matchWindowClients: () => scope.clients.matchAll({ type: "window", includeUncontrolled: true }),
    openWindow: scope.clients.openWindow,
  }, scope.navigator);
  return {
    log, alerts, openedUrls, badgeCalls, windows, caches, indexedDb, scope, host,
    flushHeldPostMessages: () => { for (const msg of heldMessages.splice(0)) options.onWindowMessage?.(msg); },
  };
}

type SwListener = (event: Event) => void;

export interface BootedServiceWorker extends FakeServiceWorker {
  readonly listeners: ReadonlyMap<string, readonly SwListener[]>;
  dispatch(type: string, fields?: object, requireWaitUntil?: boolean): Promise<void>;
  deliverPush(payload: string | object | null): Promise<void>;
  clickAlertAt(index?: number): Promise<void>;
  receivePageMessage(msg: {
    readonly data: unknown; readonly ports?: readonly MessagePort[]; readonly reply?: (data: unknown) => void;
    readonly clientId?: string; readonly clientUrl?: string;
  }): Promise<void>;
}

function setSwGlobalsForBoot(sw: FakeServiceWorker, options: FakeServiceWorkerOptions): () => void {
  const globalObj: object = globalThis;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const savedNav = new Map<string, PropertyDescriptor | undefined>();
  const patch: Record<string, unknown> = {
    ServiceWorkerGlobalScope: Object, registration: Reflect.get(sw.scope, "registration"),
    clients: Reflect.get(sw.scope, "clients"), caches: sw.caches, indexedDB: sw.indexedDb,
    skipWaiting: () => { sw.log.push("skipWaiting"); return Promise.resolve(); },
  };
  const swNav: unknown = Reflect.get(sw.scope, "navigator");
  if (typeof window === "undefined") {
    patch["location"] = Reflect.get(sw.scope, "location");
    patch["navigator"] = swNav;
  } else if (typeof navigator === "object" && typeof swNav === "object" && swNav !== null) {
    for (const key of ["setAppBadge", "clearAppBadge"] as const) {
      const fn: unknown = Reflect.get(swNav, key);
      if (typeof fn === "function") {
        savedNav.set(key, Object.getOwnPropertyDescriptor(navigator, key));
        Object.defineProperty(navigator, key, { configurable: true, writable: true, value: fn });
      }
    }
  }
  if (options.fetch !== undefined) patch["fetch"] = options.fetch;
  for (const [key, value] of Object.entries(patch)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalObj, key));
    Object.defineProperty(globalObj, key, { configurable: true, writable: true, value });
  }
  return () => {
    for (const [key, desc] of savedNav) {
      if (desc !== undefined) Object.defineProperty(navigator, key, desc);
      else Reflect.deleteProperty(navigator, key);
    }
    for (const [key, desc] of saved) {
      if (desc !== undefined) Object.defineProperty(globalObj, key, desc);
      else Reflect.deleteProperty(globalObj, key);
    }
  };
}

export async function bootConnectedServiceWorker(options: FakeServiceWorkerOptions = {}): Promise<BootedServiceWorker> {
  const sw = createFakeServiceWorker(options);
  const origin = options.origin ?? BOARD_ORIGIN;
  const listeners = new Map<string, SwListener[]>();
  const globalObj: object = globalThis;
  onTestFinished(setSwGlobalsForBoot(sw, options));
  const prevAddListener = Object.getOwnPropertyDescriptor(globalObj, "addEventListener");
  Object.defineProperty(globalObj, "addEventListener", {
    configurable: true, writable: true,
    value: (type: string, listener: SwListener) => { listeners.set(type, [...(listeners.get(type) ?? []), listener]); },
  });
  try {
    vi.resetModules();
    await import("../../pairing/shell/service-worker.ts");
  } finally {
    if (prevAddListener !== undefined) Object.defineProperty(globalObj, "addEventListener", prevAddListener);
    else Reflect.deleteProperty(globalObj, "addEventListener");
  }
  const dispatch = async (type: string, fields: object = {}, requireWaitUntil = true): Promise<void> => {
    const pending: Promise<unknown>[] = [];
    const event = Object.assign(new Event(type), fields, { waitUntil: (task: Promise<unknown>) => { pending.push(task); } });
    for (const listener of listeners.get(type) ?? []) listener(event);
    if (requireWaitUntil && pending.length === 0) throw new Error(`nothing was handed to waitUntil for "${type}"`);
    await Promise.all(pending);
  };
  return {
    ...sw, listeners, dispatch,
    deliverPush: (payload) => {
      const raw = typeof payload === "object" && payload !== null ? JSON.stringify(payload) : payload;
      return dispatch("push", { data: raw === null ? null : { text: () => raw } });
    },
    clickAlertAt: (index = 0) => dispatch("notificationclick", {
      notification: { data: sw.alerts[index]?.options.data, close: () => { sw.log.push("close"); } },
    }),
    receivePageMessage: async ({ data, ports = [], reply, clientId = "window-client-1", clientUrl = `${origin}/` }) => {
      const pending: Promise<unknown>[] = [];
      const event = new MessageEvent("message", { data });
      const source = { id: clientId, url: clientUrl, type: "window", postMessage: reply ?? (() => undefined) };
      Object.defineProperty(event, "ports", { configurable: true, value: [...ports] });
      Object.defineProperty(event, "source", { configurable: true, value: source });
      Object.defineProperty(event, "waitUntil", { configurable: true, value: (task: Promise<unknown>) => { pending.push(task); } });
      for (const listener of listeners.get("message") ?? []) listener(event);
      await Promise.all(pending);
    },
  };
}

export function shownNavigateUrl(alert: ShownAlertRecord | undefined): string | undefined {
  const raw: unknown = alert !== undefined ? Reflect.get(alert.options, "navigate") : undefined;
  return typeof raw === "string" ? raw : undefined;
}

export function alertTarget(url: string): Readonly<Record<"origin" | "pathname" | "agent" | "focus" | "question", string | null>> {
  const { origin, pathname, searchParams } = new URL(url, BOARD_ORIGIN);
  return { origin, pathname, agent: searchParams.get("agent"), focus: searchParams.get("focus"), question: searchParams.get("question") };
}

export async function tamperCachedAlertOrigin(caches: CacheStorage, agentId: string, externalOrigin: string): Promise<void> {
  for (const bucket of await caches.keys()) {
    const cache = await caches.open(bucket);
    for (const req of await cache.keys()) {
      const res = await cache.match(req);
      const body = res !== undefined ? await res.text() : "";
      if (body.includes(agentId) || body.includes(encodeURIComponent(agentId))) {
        const next = body.replaceAll(BOARD_ORIGIN, externalOrigin).replaceAll("/?agent=", `${externalOrigin}/?agent=`);
        await cache.put(req, new Response(next, res !== undefined ? { headers: res.headers } : undefined));
      }
    }
  }
}
