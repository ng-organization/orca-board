import { CONTRACT_VERSION } from "@orca-board/contract";
import { enShellRecovery, zhCnShellRecovery } from "@orca-board/i18n";
import { attachServiceWorkerPushListeners } from "../../alerts/service-worker-push.ts";
import { formatWithTailscaleHint, isFetchNetworkError } from "../../shared/shell/host-reachability.ts";
import {
  SHELL_CACHE_PREFIX, buildShellCacheName, classifyShellRequest,
  discoverHtmlShellAssets, extractCssAssetUrls, extractManifestIconUrls,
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
  handleFetch(request: Request, scheduleBackground: (task: Promise<unknown>) => void): Promise<Response> | null;
}

interface StagedShellEntry { readonly url: string; readonly response: Response }
interface StagedShellBundle { readonly activeUrls: ReadonlySet<string>; readonly writes: readonly StagedShellEntry[] }

type SwErrorReason = "upstream_error" | "network_error" | "fetch_failed";
const SW_ERROR_PAGE_CSP = "default-src 'none'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'";

function swBilingual(key: keyof typeof zhCnShellRecovery): string {
  const format = (d: typeof zhCnShellRecovery | typeof enShellRecovery): string =>
    key === "shell_recovery.unreachable_sw_body"
      ? formatWithTailscaleHint(d[key], d["shell_recovery.unreachable_tailscale_hint"])
      : d[key];
  return `${format(zhCnShellRecovery)} / ${format(enShellRecovery)}`;
}

function buildSwErrorPageHtml(reason: SwErrorReason): string {
  const heading = swBilingual(reason === "network_error" ? "shell_recovery.unreachable_heading" : "shell_recovery.sw_heading");
  const body = swBilingual(reason === "network_error" ? "shell_recovery.unreachable_sw_body" : "shell_recovery.sw_body");
  return [
    '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />',
    '<meta name="color-scheme" content="dark" /><title>orca-board</title><link rel="stylesheet" href="/boot-fallback.css" /></head><body>',
    `<main class="boot-fallback" role="alert"><div class="boot-fallback-card"><h1 class="boot-fallback-title">${heading}</h1>`,
    `<p class="boot-fallback-body">${body}</p><div class="boot-fallback-actions"><a class="boot-fallback-btn" href="/">${swBilingual("shell_recovery.reload_action")}</a></div></div></main></body></html>`,
  ].join("");
}

function buildSwErrorPageResponse(status: number, reason: SwErrorReason): Response {
  return new Response(buildSwErrorPageHtml(reason), {
    status: status >= 400 && status <= 599 ? status : 503,
    headers: {
      "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
      "content-security-policy": SW_ERROR_PAGE_CSP, "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer", "x-orca-shell-fallback": reason,
    },
  });
}

function isImmutableAssetUrl(url: string, origin: string): boolean {
  return classifyShellRequest(new URL(url), origin, "GET", "same-origin") === "immutable_asset";
}

function isRequiredShellEntryUrl(url: string): boolean {
  const pathname = new URL(url).pathname.toLowerCase();
  return pathname.endsWith(".js") || pathname.endsWith(".mjs") || pathname.endsWith(".css");
}

async function matchIntactCachedRoot(cache: Cache, rootUrl: string, origin: string): Promise<Response | null> {
  const cachedRoot = await cache.match(rootUrl);
  if (cachedRoot === undefined) return null;
  const htmlText = await cachedRoot.clone().text();
  const discovered = discoverHtmlShellAssets(htmlText, rootUrl, origin);
  for (const assetUrl of discovered.assetUrls.filter(isRequiredShellEntryUrl)) {
    if ((await cache.match(assetUrl)) === undefined) return null;
  }
  return cachedRoot;
}

async function fetchRequiredResponse(host: ServiceWorkerHost, url: string): Promise<Response> {
  const res = await host.fetch(new Request(url, { cache: "no-store" }));
  if (!res.ok) throw new Error(`Shell asset fetch failed (${String(res.status)}): ${url}`);
  return res;
}

async function stageManifestAssets(
  host: ServiceWorkerHost, manifestUrls: readonly string[],
  activeUrls: Set<string>, writes: StagedShellEntry[], stagedUrls: Set<string>,
): Promise<void> {
  for (const manifestUrl of manifestUrls) {
    const response = await fetchRequiredResponse(host, manifestUrl);
    const manifestText = await response.clone().text();
    writes.push({ url: manifestUrl, response });
    stagedUrls.add(manifestUrl);
    for (const iconUrl of extractManifestIconUrls(manifestText, manifestUrl, host.origin)) activeUrls.add(iconUrl);
  }
}

async function stageStylesheetAssets(
  host: ServiceWorkerHost, existingCache: Cache | null, stylesheetUrls: readonly string[],
  activeUrls: Set<string>, writes: StagedShellEntry[], stagedUrls: Set<string>,
): Promise<void> {
  for (const cssUrl of stylesheetUrls) {
    stagedUrls.add(cssUrl);
    const cachedCss =
      existingCache !== null && isImmutableAssetUrl(cssUrl, host.origin) ? await existingCache.match(cssUrl) : undefined;
    let cssText: string;
    if (cachedCss !== undefined) {
      cssText = await cachedCss.text();
    } else {
      const response = await fetchRequiredResponse(host, cssUrl);
      cssText = await response.clone().text();
      writes.push({ url: cssUrl, response });
    }
    for (const fontUrl of extractCssAssetUrls(cssText, cssUrl, host.origin)) activeUrls.add(fontUrl);
  }
}

async function stageRemainingAsset(
  host: ServiceWorkerHost, existingCache: Cache | null, url: string,
): Promise<StagedShellEntry | null> {
  if (existingCache !== null && isImmutableAssetUrl(url, host.origin) && (await existingCache.match(url)) !== undefined) {
    return null;
  }
  return { url, response: await fetchRequiredResponse(host, url) };
}

async function stageShellAssets(
  host: ServiceWorkerHost, existingCache: Cache | null, htmlText: string, rootUrl: string,
): Promise<StagedShellBundle> {
  const discovered = discoverHtmlShellAssets(htmlText, rootUrl, host.origin);
  const activeUrls = new Set<string>([rootUrl, ...discovered.assetUrls]);
  const writes: StagedShellEntry[] = [];
  const stagedUrls = new Set<string>([rootUrl]);

  await stageManifestAssets(host, discovered.manifestUrls, activeUrls, writes, stagedUrls);
  await stageStylesheetAssets(host, existingCache, discovered.stylesheetUrls, activeUrls, writes, stagedUrls);

  const remaining = await Promise.all(
    [...activeUrls].filter((url) => !stagedUrls.has(url)).map((url) => stageRemainingAsset(host, existingCache, url)),
  );
  for (const item of remaining) if (item !== null) writes.push(item);
  return { activeUrls, writes };
}

async function commitStagedShell(
  cache: Cache, rootUrl: string, rootResponse: Response, staged: StagedShellBundle,
): Promise<void> {
  for (const entry of staged.writes) await cache.put(entry.url, entry.response);
  await cache.put(rootUrl, rootResponse);
  for (const cachedReq of await cache.keys()) {
    if (!staged.activeUrls.has(cachedReq.url)) await cache.delete(cachedReq.url);
  }
}

async function precacheShellOnInstall(host: ServiceWorkerHost, cacheName: string, rootUrl: string): Promise<void> {
  const indexRes = await fetchRequiredResponse(host, rootUrl);
  const htmlText = await indexRes.clone().text();
  const staged = await stageShellAssets(host, null, htmlText, rootUrl);
  const cache = await host.caches.open(cacheName);
  await commitStagedShell(cache, rootUrl, indexRes, staged);
  await host.skipWaiting();
}

async function evictSupersededCaches(host: ServiceWorkerHost, cacheName: string): Promise<void> {
  for (const key of await host.caches.keys()) {
    if (key.startsWith(SHELL_CACHE_PREFIX) && key !== cacheName) await host.caches.delete(key);
  }
  await host.claimClients();
}

async function syncNavigationShellInBackground(
  host: ServiceWorkerHost, cache: Cache, htmlResponse: Response, rootUrl: string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  try {
    const htmlText = await htmlResponse.clone().text();
    const staged = await stageShellAssets(host, cache, htmlText, rootUrl);
    await commitStagedShell(cache, rootUrl, htmlResponse, staged);
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

function isHtmlResponse(response: Response): boolean {
  return (response.headers.get("content-type") ?? "").toLowerCase().includes("text/html");
}

function buildNavigationHeaders(request: Request): Headers {
  const headers = new Headers();
  headers.set("accept", request.headers.get("accept") ?? "text/html");
  const lang = request.headers.get("accept-language");
  if (lang !== null) headers.set("accept-language", lang);
  return headers;
}

async function respondShellNavigation(
  host: ServiceWorkerHost, cacheName: string, rootUrl: string,
  request: Request, scheduleBackground: (task: Promise<unknown>) => void,
): Promise<Response> {
  const cache = await host.caches.open(cacheName);
  try {
    const fresh = await host.fetch(new Request(rootUrl, { cache: "no-store", headers: buildNavigationHeaders(request) }));
    if (!fresh.ok) {
      const intactCached = await matchIntactCachedRoot(cache, rootUrl, host.origin);
      if (intactCached !== null) return intactCached;
      return isHtmlResponse(fresh) ? fresh : buildSwErrorPageResponse(fresh.status, "upstream_error");
    }
    const htmlForSync = fresh.clone();
    scheduleBackground(syncNavigationShellInBackground(host, cache, htmlForSync, rootUrl));
    return fresh;
  } catch (err: unknown) {
    const intactCached = await matchIntactCachedRoot(cache, rootUrl, host.origin);
    if (intactCached !== null) return intactCached;
    const reason = isFetchNetworkError(err) ? "network_error" : "fetch_failed";
    return buildSwErrorPageResponse(503, reason);
  }
}

async function respondImmutableShellAsset(
  host: ServiceWorkerHost, cacheName: string, request: Request, canonicalUrl: string,
): Promise<Response> {
  const cache = await host.caches.open(cacheName);
  const cached = await cache.match(canonicalUrl);
  if (cached !== undefined) return cached;
  // Pass through uncached immutable assets without writing to the shared shell bucket;
  // only commitStagedShell promotes a complete versioned set atomically.
  return host.fetch(request);
}

async function respondRevalidateShellAsset(
  host: ServiceWorkerHost, cacheName: string, request: Request, canonicalUrl: string,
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
  host: ServiceWorkerHost, version: string = CONTRACT_VERSION,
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
        case "bypass": return null;
        case "navigation": return respondShellNavigation(host, cacheName, rootUrl, request, scheduleBackground);
        case "immutable_asset":
          parsed.hash = "";
          return respondImmutableShellAsset(host, cacheName, request, parsed.toString());
        case "revalidate_asset":
          parsed.hash = "";
          return respondRevalidateShellAsset(host, cacheName, request, parsed.toString());
      }
    },
  };
}

interface ExtendableEventLike { waitUntil(promise: Promise<unknown>): void }
interface FetchEventLike extends ExtendableEventLike {
  readonly request: Request;
  respondWith(response: Promise<Response>): void;
}
interface WorkerClientsLike { claim(): Promise<void> }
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
  return isExtendableEvent(event) && "request" in event && event.request instanceof Request && "respondWith" in event && typeof event.respondWith === "function";
}
function isWorkerClients(value: unknown): value is WorkerClientsLike {
  return typeof value === "object" && value !== null && "claim" in value && typeof value.claim === "function";
}
function isServiceWorkerGlobal(scope: object): scope is WorkerGlobalLike {
  return "ServiceWorkerGlobalScope" in scope && "skipWaiting" in scope && typeof scope.skipWaiting === "function" && "clients" in scope && isWorkerClients(scope.clients);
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
    const responsePromise = controller.handleFetch(event.request, (task) => { event.waitUntil(task); });
    if (responsePromise !== null) event.respondWith(responsePromise);
  });
  attachServiceWorkerPushListeners(globalScope);
}

attachGlobalServiceWorker();
