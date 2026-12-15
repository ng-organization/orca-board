import { API_PREFIX } from "@orca-board/contract";
import { expect, it } from "vitest";
import {
  getLastServiceWorkerRegistrationOutcome,
  registerBoardServiceWorker,
  startBoardServiceWorkerRegistration,
  type ServiceWorkerContainerLike,
  type ServiceWorkerRegistrationOutcome,
} from "./register-service-worker.ts";
import {
  createBoardServiceWorkerController,
  type BoardServiceWorkerController,
  type ServiceWorkerHost,
} from "./service-worker.ts";
import {
  SHELL_CACHE_PREFIX,
  buildShellCacheName,
  classifyShellRequest,
  discoverHtmlShellAssets,
  extractCssAssetUrls,
  extractManifestIconUrls,
  type DiscoveredHtmlShell,
  type ShellRequestKind,
} from "./shell-assets.ts";

const TEST_ORIGIN = ["http:", "", "board.local"].join("/");

class FakeCache implements Cache {
  private readonly map = new Map<string, Response>();
  private keyOf(req: RequestInfo | URL): string {
    return typeof req === "string" ? req : req instanceof URL ? req.toString() : req.url;
  }
  match(req: RequestInfo | URL): Promise<Response | undefined> {
    return Promise.resolve(this.map.get(this.keyOf(req))?.clone());
  }
  matchAll(): Promise<readonly Response[]> {
    return Promise.resolve([...this.map.values()].map((r) => r.clone()));
  }
  async add(req: RequestInfo | URL): Promise<void> { await this.put(this.keyOf(req), new Response("ok")); }
  async addAll(reqs: Iterable<RequestInfo>): Promise<void> { for (const req of reqs) await this.add(req); }
  put(req: RequestInfo | URL, res: Response): Promise<void> {
    this.map.set(this.keyOf(req), res.clone());
    return Promise.resolve();
  }
  delete(req: RequestInfo | URL): Promise<boolean> { return Promise.resolve(this.map.delete(this.keyOf(req))); }
  keys(): Promise<readonly Request[]> { return Promise.resolve([...this.map.keys()].map((u) => new Request(u))); }
}

class FakeCacheStorage implements CacheStorage {
  readonly buckets = new Map<string, FakeCache>();
  async match(req: RequestInfo | URL): Promise<Response | undefined> {
    for (const cache of this.buckets.values()) {
      const hit = await cache.match(req);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }
  has(name: string): Promise<boolean> { return Promise.resolve(this.buckets.has(name)); }
  open(name: string): Promise<Cache> {
    const bucket = this.buckets.get(name) ?? new FakeCache();
    this.buckets.set(name, bucket);
    return Promise.resolve(bucket);
  }
  delete(name: string): Promise<boolean> { return Promise.resolve(this.buckets.delete(name)); }
  keys(): Promise<string[]> { return Promise.resolve([...this.buckets.keys()]); }
}

interface RouteEntry {
  readonly status?: number;
  readonly body: string;
  readonly contentType?: string;
}

function createFakeHost(params: {
  readonly routes: Readonly<Record<string, RouteEntry>>;
  readonly isOffline: () => boolean;
}): {
  readonly host: ServiceWorkerHost;
  readonly caches: FakeCacheStorage;
  skippedWaiting(): number;
  claimedClients(): number;
} {
  const caches = new FakeCacheStorage();
  let skipCount = 0;
  let claimCount = 0;
  const host: ServiceWorkerHost = {
    origin: TEST_ORIGIN,
    scriptPathname: "/assets/service-worker-v1.js",
    caches,
    fetch(input) {
      if (params.isOffline()) return Promise.reject(new TypeError("Network offline"));
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const entry = params.routes[new URL(urlStr, TEST_ORIGIN).pathname];
      if (entry === undefined) return Promise.resolve(new Response("Not Found", { status: 404 }));
      return Promise.resolve(
        new Response(entry.body, {
          status: entry.status ?? 200,
          headers: { "content-type": entry.contentType ?? "text/plain" },
        }),
      );
    },
    skipWaiting() {
      skipCount += 1;
      return Promise.resolve();
    },
    claimClients() {
      claimCount += 1;
      return Promise.resolve();
    },
  };
  return { host, caches, skippedWaiting: () => skipCount, claimedClients: () => claimCount };
}

function makeSampleShellRoutes(): Readonly<Record<string, RouteEntry>> {
  const html = [
    "<!doctype html><html><head>",
    '<link rel="manifest" href="/manifest.webmanifest" />',
    '<link rel="apple-touch-icon" href="/apple-touch-icon.png" />',
    '<link rel="stylesheet" href="/assets/index-v1.css" />',
    "</head><body><h1>orca-board</h1>",
    '<script type="module" src="/assets/index-v1.js"></script></body></html>',
  ].join("");
  return {
    "/": { body: html, contentType: "text/html" },
    "/manifest.webmanifest": {
      body: '{"display":"standalone","icons":[{"src":"/icon-192.png"},{"src":"/icon-512.png"}]}',
      contentType: "application/manifest+json",
    },
    "/apple-touch-icon.png": { body: "png-180", contentType: "image/png" },
    "/icon-192.png": { body: "png-192", contentType: "image/png" },
    "/icon-512.png": { body: "png-512", contentType: "image/png" },
    "/assets/index-v1.css": { body: "body{background:#101114}", contentType: "text/css" },
    "/assets/index-v1.js": { body: "console.log('boot')", contentType: "text/javascript" },
    "/assets/service-worker-v1.js": { body: "sw", contentType: "text/javascript" },
  };
}

it("classifies shell vs API/health/non-GET requests strictly", () => {
  const kinds: readonly ShellRequestKind[] = [
    classifyShellRequest(new URL(`${TEST_ORIGIN}/`), TEST_ORIGIN, "GET", "navigate"),
    classifyShellRequest(new URL(`${TEST_ORIGIN}/assets/app-123.js`), TEST_ORIGIN, "GET", "cors"),
    classifyShellRequest(new URL(`${TEST_ORIGIN}/manifest.webmanifest`), TEST_ORIGIN, "GET", "no-cors"),
    classifyShellRequest(new URL(`${TEST_ORIGIN}${API_PREFIX}/agents`), TEST_ORIGIN, "GET", "cors"),
    classifyShellRequest(new URL(`${TEST_ORIGIN}/health`), TEST_ORIGIN, "GET", "cors"),
    classifyShellRequest(new URL(`${TEST_ORIGIN}/assets/app-123.js`), TEST_ORIGIN, "POST", "cors"),
  ];
  expect(kinds).toEqual([
    "navigation",
    "immutable_asset",
    "revalidate_asset",
    "bypass",
    "bypass",
    "bypass",
  ]);
});

it("extracts shell assets from HTML, manifest JSON, and CSS font urls", () => {
  const html = [
    "<!doctype html><html><head>",
    '<link rel="manifest" href="/manifest.webmanifest" />',
    '<link rel="icon" href="/icon-192.png" />',
    '<link rel="apple-touch-icon" href="/apple-touch-icon.png" />',
    '<link rel="stylesheet" crossorigin href="/assets/index-abc.css" />',
    '<script type="module" crossorigin src="/assets/index-abc.js"></script>',
    "</head></html>",
  ].join("");
  const discovered: DiscoveredHtmlShell = discoverHtmlShellAssets(html, `${TEST_ORIGIN}/`, TEST_ORIGIN);
  expect(discovered.manifestUrls).toEqual([`${TEST_ORIGIN}/manifest.webmanifest`]);
  expect(discovered.stylesheetUrls).toEqual([`${TEST_ORIGIN}/assets/index-abc.css`]);
  expect(discovered.assetUrls).toContain(`${TEST_ORIGIN}/assets/index-abc.js`);
  expect(discovered.assetUrls).toContain(`${TEST_ORIGIN}/apple-touch-icon.png`);

  const icons = extractManifestIconUrls(
    '{"icons":[{"src":"/icon-192.png"},{"src":"/icon-512.png"}]}',
    `${TEST_ORIGIN}/manifest.webmanifest`,
    TEST_ORIGIN,
  );
  expect(icons).toEqual([`${TEST_ORIGIN}/icon-192.png`, `${TEST_ORIGIN}/icon-512.png`]);

  const fonts = extractCssAssetUrls(
    '@font-face { src: url("./mono-hash.woff2") format("woff2"), url("data:font/woff2;base64,AA=="); }',
    `${TEST_ORIGIN}/assets/index-abc.css`,
    TEST_ORIGIN,
  );
  expect(fonts).toEqual([`${TEST_ORIGIN}/assets/mono-hash.woff2`]);
});

it("precaches shell on install, evicts old caches on activate, serves offline, and bypasses /api/*", async () => {
  let offline = false;
  const env = createFakeHost({ isOffline: () => offline, routes: makeSampleShellRoutes() });
  await env.caches.open(`${SHELL_CACHE_PREFIX}old-v0:/assets/service-worker-v0.js`);

  const controller: BoardServiceWorkerController = createBoardServiceWorkerController(env.host, "2026-12-15");
  expect(controller.cacheName).toBe(buildShellCacheName("2026-12-15", "/assets/service-worker-v1.js"));

  await controller.handleInstall();
  expect(env.skippedWaiting()).toBe(1);

  await controller.handleActivate();
  expect(env.claimedClients()).toBe(1);
  expect(await env.caches.keys()).toEqual([controller.cacheName]);

  expect(controller.handleFetch(new Request(`${TEST_ORIGIN}${API_PREFIX}/agents`), () => undefined)).toBeNull();

  offline = true;
  const navRes = await controller.handleFetch(new Request(`${TEST_ORIGIN}/`), () => undefined);
  expect(navRes?.status).toBe(200);
  expect(await navRes?.text()).toContain("<h1>orca-board</h1>");

  const jsRes = await controller.handleFetch(new Request(`${TEST_ORIGIN}/assets/index-v1.js`), () => undefined);
  expect(await jsRes?.text()).toBe("console.log('boot')");

  const manifestRes = await controller.handleFetch(new Request(`${TEST_ORIGIN}/manifest.webmanifest`), () => undefined);
  expect(manifestRes?.status).toBe(200);

  const activeCache = await env.caches.open(controller.cacheName);
  const cachedPaths = (await activeCache.keys()).map((r) => new URL(r.url).pathname);
  expect(cachedPaths.filter((p) => p.startsWith(API_PREFIX))).toEqual([]);
  expect(cachedPaths).toEqual(expect.arrayContaining(["/", "/assets/index-v1.js", "/assets/index-v1.css", "/icon-512.png"]));
});

it("registers service worker with root scope / and returns structured errors on failure", async () => {
  const calls: Array<{ readonly url: string; readonly scope: string | undefined }> = [];
  const container: ServiceWorkerContainerLike = {
    register(scriptURL, options) {
      calls.push({ url: scriptURL, scope: options?.scope });
      return Promise.resolve({});
    },
  };
  const okOutcome: ServiceWorkerRegistrationOutcome = await registerBoardServiceWorker({
    container,
    scriptUrl: "/assets/service-worker-test.js",
  });
  expect(okOutcome).toEqual({ ok: true, scriptUrl: "/assets/service-worker-test.js" });
  expect(calls).toEqual([{ url: "/assets/service-worker-test.js", scope: "/" }]);

  startBoardServiceWorkerRegistration();
  expect(await registerBoardServiceWorker({ container: null })).toEqual({
    ok: false,
    reason: "service_worker_unsupported",
  });
  expect(getLastServiceWorkerRegistrationOutcome()).toEqual({
    ok: false,
    reason: "service_worker_unsupported",
  });

  const failing: ServiceWorkerContainerLike = {
    register: () => Promise.reject(new Error("SecurityError")),
  };
  expect(await registerBoardServiceWorker({ container: failing, scriptUrl: "/sw.js" })).toEqual({
    ok: false,
    reason: "SecurityError",
  });
});

it("aborts install, skips skipWaiting, and preserves old caches when index or sub-assets fail", async () => {
  const baseRoutes = makeSampleShellRoutes();
  const oldCacheName = `${SHELL_CACHE_PREFIX}old-v0:/assets/service-worker-v0.js`;
  for (const brokenPatch of [
    { "/": { status: 503, body: "restarting" } },
    { "/assets/index-v1.js": { status: 503, body: "unavailable" } },
  ] as const) {
    const env = createFakeHost({ isOffline: () => false, routes: { ...baseRoutes, ...brokenPatch } });
    await (await env.caches.open(oldCacheName)).put(`${TEST_ORIGIN}/`, new Response("<h1>old-shell</h1>"));
    const ctrl = createBoardServiceWorkerController(env.host, "2026-12-15");
    await expect(ctrl.handleInstall()).rejects.toThrow();
    expect(env.skippedWaiting()).toBe(0);
    expect(await env.caches.keys()).toEqual([oldCacheName]);
  }
});

it("keeps cached rootUrl and old shell assets intact when online navigation sub-asset sync fails", async () => {
  let offline = false;
  const routes: Record<string, RouteEntry> = { ...makeSampleShellRoutes() };
  const env = createFakeHost({ isOffline: () => offline, routes });
  const controller = createBoardServiceWorkerController(env.host, "2026-12-15");
  await controller.handleInstall();

  routes["/"] = {
    body: [
      '<!doctype html><html><head><link rel="manifest" href="/manifest.webmanifest" />',
      '<link rel="stylesheet" href="/assets/index-v2.css" /></head>',
      '<body><h1>orca-board-v2</h1><script type="module" src="/assets/index-v2.js"></script></body></html>',
    ].join(""),
    contentType: "text/html",
  };
  routes["/assets/index-v2.css"] = { body: "body{margin:0}", contentType: "text/css" };
  routes["/assets/index-v2.js"] = { status: 503, body: "deploying" };

  const bgTasks: Array<Promise<unknown>> = [];
  const onlineNav = await controller.handleFetch(new Request(`${TEST_ORIGIN}/`), (t) => { bgTasks.push(t); });
  expect(await onlineNav?.text()).toContain("<h1>orca-board-v2</h1>");
  await Promise.allSettled(bgTasks);

  offline = true;
  const offlineNav = await controller.handleFetch(new Request(`${TEST_ORIGIN}/`), () => undefined);
  expect(await offlineNav?.text()).toContain("<h1>orca-board</h1>");
  const offlineOldJs = await controller.handleFetch(new Request(`${TEST_ORIGIN}/assets/index-v1.js`), () => undefined);
  expect(await offlineOldJs?.text()).toBe("console.log('boot')");

  offline = false;
  routes["/assets/index-v2.js"] = { body: "console.log('boot-v2')", contentType: "text/javascript" };
  const retryTasks: Array<Promise<unknown>> = [];
  await controller.handleFetch(new Request(`${TEST_ORIGIN}/`), (t) => { retryTasks.push(t); });
  await Promise.all(retryTasks);

  offline = true;
  const upgradedNav = await controller.handleFetch(new Request(`${TEST_ORIGIN}/`), () => undefined);
  expect(await upgradedNav?.text()).toContain("<h1>orca-board-v2</h1>");
  const upgradedJs = await controller.handleFetch(new Request(`${TEST_ORIGIN}/assets/index-v2.js`), () => undefined);
  expect(await upgradedJs?.text()).toBe("console.log('boot-v2')");
  const activeCache = await env.caches.open(controller.cacheName);
  expect(await activeCache.match(`${TEST_ORIGIN}/assets/index-v1.js`)).toBeUndefined();
});
