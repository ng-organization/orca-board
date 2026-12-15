import { CONTRACT_VERSION } from "@orca-board/contract";
import {
  SHELL_CACHE_PREFIX,
  buildShellCacheName,
  classifyShellRequest,
  discoverHtmlShellAssets,
  extractCssAssetUrls,
  extractManifestIconUrls,
} from "./shell-assets.ts";

export interface ServiceWorkerHost {
  readonly origin: string;
  readonly scriptPathname: string;
  readonly caches: CacheStorage;
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  skipWaiting(): Promise<void>;
  claimClients(): Promise<void>;
}

export interface BoardServiceWorkerController {
  readonly cacheName: string;
  handleInstall(): Promise<void>;
  handleActivate(): Promise<void>;
  handleFetch(
    request: Request,
    scheduleBackground: (task: Promise<unknown>) => void,
  ): Promise<Response> | null;
}

async function fetchAndCacheTextAsset(
  host: ServiceWorkerHost,
  cache: Cache,
  url: string,
): Promise<string | null> {
  try {
    const res = await host.fetch(new Request(url, { cache: "no-cache" }));
    if (!res.ok) return null;
    const text = await res.clone().text();
    await cache.put(url, res);
    return text;
  } catch (err: unknown) {
    if (err instanceof Error) return null;
    throw err;
  }
}

async function ensureCachedAsset(
  host: ServiceWorkerHost,
  cache: Cache,
  url: string,
): Promise<void> {
  const existing = await cache.match(url);
  if (existing !== undefined) return;
  try {
    const res = await host.fetch(new Request(url, { cache: "no-cache" }));
    if (res.ok) await cache.put(url, res);
  } catch (err: unknown) {
    if (err instanceof Error) return;
    throw err;
  }
}

async function syncShellAssetsFromHtml(
  host: ServiceWorkerHost,
  cache: Cache,
  htmlText: string,
  rootUrl: string,
): Promise<void> {
  const discovered = discoverHtmlShellAssets(htmlText, rootUrl, host.origin);
  const activeUrls = new Set<string>([
    rootUrl,
    new URL(host.scriptPathname, host.origin).toString(),
    ...discovered.assetUrls,
  ]);

  for (const manifestUrl of discovered.manifestUrls) {
    const manifestText = await fetchAndCacheTextAsset(host, cache, manifestUrl);
    if (manifestText !== null) {
      for (const iconUrl of extractManifestIconUrls(manifestText, manifestUrl, host.origin)) {
        activeUrls.add(iconUrl);
      }
    }
  }

  for (const cssUrl of discovered.stylesheetUrls) {
    const cssText = await fetchAndCacheTextAsset(host, cache, cssUrl);
    if (cssText !== null) {
      for (const fontUrl of extractCssAssetUrls(cssText, cssUrl, host.origin)) {
        activeUrls.add(fontUrl);
      }
    }
  }

  const fetchedAlready = new Set<string>([
    rootUrl,
    ...discovered.manifestUrls,
    ...discovered.stylesheetUrls,
  ]);
  await Promise.all(
    [...activeUrls]
      .filter((url) => !fetchedAlready.has(url))
      .map((url) => ensureCachedAsset(host, cache, url)),
  );

  for (const cachedReq of await cache.keys()) {
    if (!activeUrls.has(cachedReq.url)) {
      await cache.delete(cachedReq.url);
    }
  }
}

async function precacheShellOnInstall(
  host: ServiceWorkerHost,
  cacheName: string,
  rootUrl: string,
): Promise<void> {
  await host.skipWaiting();
  const cache = await host.caches.open(cacheName);
  const indexRes = await host.fetch(new Request(rootUrl, { cache: "no-cache" }));
  if (!indexRes.ok) return;
  const htmlText = await indexRes.clone().text();
  await cache.put(rootUrl, indexRes);
  await syncShellAssetsFromHtml(host, cache, htmlText, rootUrl);
}

async function evictSupersededCaches(
  host: ServiceWorkerHost,
  cacheName: string,
): Promise<void> {
  for (const key of await host.caches.keys()) {
    if (key.startsWith(SHELL_CACHE_PREFIX) && key !== cacheName) {
      await host.caches.delete(key);
    }
  }
  await host.claimClients();
}

async function respondShellNavigation(
  host: ServiceWorkerHost,
  cacheName: string,
  rootUrl: string,
  scheduleBackground: (task: Promise<unknown>) => void,
): Promise<Response> {
  const cache = await host.caches.open(cacheName);
  try {
    const fresh = await host.fetch(new Request(rootUrl, { cache: "no-cache" }));
    if (!fresh.ok) return (await cache.match(rootUrl)) ?? fresh;
    const htmlClone = fresh.clone();
    await cache.put(rootUrl, fresh.clone());
    scheduleBackground(
      htmlClone
        .text()
        .then((htmlText) => syncShellAssetsFromHtml(host, cache, htmlText, rootUrl)),
    );
    return fresh;
  } catch (err: unknown) {
    const cached = await cache.match(rootUrl);
    if (cached !== undefined) return cached;
    throw err;
  }
}

async function respondImmutableShellAsset(
  host: ServiceWorkerHost,
  cacheName: string,
  request: Request,
  canonicalUrl: string,
): Promise<Response> {
  const cache = await host.caches.open(cacheName);
  const cached = await cache.match(canonicalUrl);
  if (cached !== undefined) return cached;
  const res = await host.fetch(request);
  if (res.ok) await cache.put(canonicalUrl, res.clone());
  return res;
}

async function respondRevalidateShellAsset(
  host: ServiceWorkerHost,
  cacheName: string,
  request: Request,
  canonicalUrl: string,
): Promise<Response> {
  const cache = await host.caches.open(cacheName);
  try {
    const res = await host.fetch(request);
    if (res.ok) {
      await cache.put(canonicalUrl, res.clone());
      return res;
    }
    return (await cache.match(canonicalUrl)) ?? res;
  } catch (err: unknown) {
    const cached = await cache.match(canonicalUrl);
    if (cached !== undefined) return cached;
    throw err;
  }
}

export function createBoardServiceWorkerController(
  host: ServiceWorkerHost,
  version: string = CONTRACT_VERSION,
): BoardServiceWorkerController {
  const cacheName = buildShellCacheName(version, host.scriptPathname);
  const rootUrl = new URL("/", host.origin).toString();
  return {
    cacheName,
    handleInstall: () => precacheShellOnInstall(host, cacheName, rootUrl),
    handleActivate: () => evictSupersededCaches(host, cacheName),
    handleFetch(request, scheduleBackground) {
      const parsed = new URL(request.url);
      const kind = classifyShellRequest(parsed, host.origin, request.method, request.mode);
      switch (kind) {
        case "bypass":
          return null;
        case "navigation":
          return respondShellNavigation(host, cacheName, rootUrl, scheduleBackground);
        case "immutable_asset": {
          parsed.hash = "";
          return respondImmutableShellAsset(host, cacheName, request, parsed.toString());
        }
        case "revalidate_asset": {
          parsed.hash = "";
          return respondRevalidateShellAsset(host, cacheName, request, parsed.toString());
        }
      }
    },
  };
}

interface ExtendableEventLike {
  waitUntil(promise: Promise<unknown>): void;
}

interface FetchEventLike extends ExtendableEventLike {
  readonly request: Request;
  respondWith(response: Promise<Response>): void;
}

interface WorkerClientsLike {
  claim(): Promise<void>;
}

interface WorkerGlobalLike {
  readonly location: Location;
  readonly caches: CacheStorage;
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  addEventListener(type: string, listener: (event: Event) => void): void;
  skipWaiting(): Promise<void>;
  readonly clients: WorkerClientsLike;
}

function isExtendableEvent(event: Event): event is Event & ExtendableEventLike {
  return "waitUntil" in event && typeof event.waitUntil === "function";
}

function isFetchEvent(event: Event): event is Event & FetchEventLike {
  return (
    isExtendableEvent(event) &&
    "request" in event &&
    event.request instanceof Request &&
    "respondWith" in event &&
    typeof event.respondWith === "function"
  );
}

function isWorkerClients(value: unknown): value is WorkerClientsLike {
  return typeof value === "object" && value !== null && "claim" in value && typeof value.claim === "function";
}

function isServiceWorkerGlobal(scope: object): scope is WorkerGlobalLike {
  return (
    "ServiceWorkerGlobalScope" in scope &&
    "skipWaiting" in scope &&
    typeof scope.skipWaiting === "function" &&
    "clients" in scope &&
    isWorkerClients(scope.clients)
  );
}

function attachGlobalServiceWorker(): void {
  const globalScope: object = globalThis;
  if (!isServiceWorkerGlobal(globalScope)) return;
  const controller = createBoardServiceWorkerController({
    origin: globalScope.location.origin,
    scriptPathname: globalScope.location.pathname,
    caches: globalScope.caches,
    fetch: (input, init) => globalScope.fetch(input, init),
    skipWaiting: () => globalScope.skipWaiting(),
    claimClients: () => globalScope.clients.claim(),
  });
  globalScope.addEventListener("install", (event: Event) => {
    if (isExtendableEvent(event)) event.waitUntil(controller.handleInstall());
  });
  globalScope.addEventListener("activate", (event: Event) => {
    if (isExtendableEvent(event)) event.waitUntil(controller.handleActivate());
  });
  globalScope.addEventListener("fetch", (event: Event) => {
    if (!isFetchEvent(event)) return;
    const responsePromise = controller.handleFetch(event.request, (task) => {
      event.waitUntil(task);
    });
    if (responsePromise !== null) event.respondWith(responsePromise);
  });
}

attachGlobalServiceWorker();
