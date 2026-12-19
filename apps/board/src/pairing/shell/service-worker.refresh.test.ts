import { expect, it } from "vitest";
import { createBoardServiceWorkerController, type ServiceWorkerHost } from "./service-worker.ts";
import { buildShellCacheName } from "./shell-assets.ts";

// 验收 #843：AC1（拉页面壳绕过 HTTP 缓存）、AC2（换新不留旧壳）。
// 只看外面看得到的行为：host.fetch 实际收到的 Request.cache，以及 CacheStorage 里留下了什么。

const TEST_ORIGIN = ["http:", "", "board.local"].join("/");
const NEW_VERSION = "2026-12-19";
const SCRIPT_PATHNAME = "/assets/service-worker-v1.js";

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
  private readonly buckets = new Map<string, FakeCache>();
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

interface RouteEntry { readonly status?: number; readonly body: string; readonly contentType: string }
interface RecordedFetch { readonly path: string; readonly cache: RequestCache }

/** 把 host.fetch 收到的 (input, init) 还原成浏览器真正会发出的 Request，读它的 cache。 */
function toEffectiveRequest(input: RequestInfo | URL, init?: RequestInit): Request {
  if (input instanceof Request) return new Request(input, init);
  return new Request(input instanceof URL ? input : new URL(input, TEST_ORIGIN), init);
}

function createRecordingHost(routes: Record<string, RouteEntry>): {
  readonly host: ServiceWorkerHost;
  readonly caches: FakeCacheStorage;
  readonly fetches: RecordedFetch[];
  setOffline(next: boolean): void;
} {
  const caches = new FakeCacheStorage();
  const fetches: RecordedFetch[] = [];
  let offline = false;
  const host: ServiceWorkerHost = {
    origin: TEST_ORIGIN,
    scriptPathname: SCRIPT_PATHNAME,
    caches,
    fetch(input, init) {
      const req = toEffectiveRequest(input, init);
      const path = new URL(req.url).pathname;
      fetches.push({ path, cache: req.cache });
      if (offline) return Promise.reject(new TypeError("Network offline"));
      const entry = routes[path];
      if (entry === undefined) return Promise.resolve(new Response("Not Found", { status: 404 }));
      return Promise.resolve(
        new Response(entry.body, { status: entry.status ?? 200, headers: { "content-type": entry.contentType } }),
      );
    },
    skipWaiting: () => Promise.resolve(),
    claimClients: () => Promise.resolve(),
  };
  return { host, caches, fetches, setOffline(next) { offline = next; } };
}

function shellHtml(tag: string, opts: { readonly withAppleIcon: boolean }): string {
  return [
    "<!doctype html><html><head>",
    '<link rel="manifest" href="/manifest.webmanifest" />',
    opts.withAppleIcon ? '<link rel="apple-touch-icon" href="/apple-touch-icon.png" />' : "",
    `<link rel="stylesheet" href="/assets/index-${tag}.css" />`,
    `</head><body><h1>orca-board-${tag}</h1>`,
    `<script type="module" src="/assets/index-${tag}.js"></script></body></html>`,
  ].join("");
}

/** 放进 routes：tag 这一版的页面壳（首页与 /index.html 同一份 HTML）及其引用的资产。 */
function putShellVersion(routes: Record<string, RouteEntry>, tag: string, opts: { readonly withAppleIcon: boolean }): void {
  const html: RouteEntry = { body: shellHtml(tag, opts), contentType: "text/html" };
  routes["/"] = html;
  routes["/index.html"] = html;
  routes[`/assets/index-${tag}.css`] = { body: `body{--shell:${tag}}`, contentType: "text/css" };
  routes[`/assets/index-${tag}.js`] = { body: `console.log('boot-${tag}')`, contentType: "text/javascript" };
}

function makeRoutes(): Record<string, RouteEntry> {
  const routes: Record<string, RouteEntry> = {
    "/manifest.webmanifest": {
      body: '{"display":"standalone","icons":[{"src":"/icon-192.png"},{"src":"/icon-512.png"}]}',
      contentType: "application/manifest+json",
    },
    "/apple-touch-icon.png": { body: "png-180", contentType: "image/png" },
    "/icon-192.png": { body: "png-192", contentType: "image/png" },
    "/icon-512.png": { body: "png-512", contentType: "image/png" },
  };
  putShellVersion(routes, "v1", { withAppleIcon: true });
  return routes;
}

async function navigateAndSettle(
  controller: ReturnType<typeof createBoardServiceWorkerController>, path: string,
): Promise<Response | undefined> {
  const background: Array<Promise<unknown>> = [];
  const res = await controller.handleFetch(new Request(`${TEST_ORIGIN}${path}`), (task) => { background.push(task); });
  await Promise.all(background);
  return res ?? undefined;
}

async function cachedPaths(cache: Cache): Promise<string[]> {
  return (await cache.keys()).map((r) => new URL(r.url).pathname).sort();
}

it("AC1：install 预缓存首页与全部壳资产时，发给 host.fetch 的 Request.cache 都是 no-store", async () => {
  const env = createRecordingHost(makeRoutes());
  const controller = createBoardServiceWorkerController(env.host, NEW_VERSION);

  await controller.handleInstall();

  expect(env.fetches.map((f) => f.path)).toEqual(expect.arrayContaining([
    "/", "/manifest.webmanifest", "/apple-touch-icon.png", "/icon-192.png", "/icon-512.png",
    "/assets/index-v1.css", "/assets/index-v1.js",
  ]));
  expect(env.fetches.filter((f) => f.cache !== "no-store")).toEqual([]);
});

it.each(["/", "/index.html"])(
  "AC1：导航 %s 拉页面壳（含导航后后台同步新版资产）时，发给 host.fetch 的 Request.cache 都是 no-store",
  async (navPath) => {
    const routes = makeRoutes();
    const env = createRecordingHost(routes);
    const controller = createBoardServiceWorkerController(env.host, NEW_VERSION);
    await controller.handleInstall();
    putShellVersion(routes, "v2", { withAppleIcon: true });
    env.fetches.length = 0;

    const res = await navigateAndSettle(controller, navPath);

    expect(await res?.text()).toContain("<h1>orca-board-v2</h1>");
    expect(env.fetches.length).toBeGreaterThan(0);
    expect(env.fetches.filter((f) => f.cache !== "no-store")).toEqual([]);
  },
);

it("AC2：存在多个旧 orca-board-shell:* 缓存时，新版 install + activate 后缓存列表只剩新版 cacheName，离线导航拿到的是新壳", async () => {
  const env = createRecordingHost(makeRoutes());
  const oldNames = [
    buildShellCacheName("2026-12-01", "/assets/service-worker-v0.js"),
    buildShellCacheName("2026-12-10", SCRIPT_PATHNAME),
    buildShellCacheName(NEW_VERSION, "/assets/service-worker-v0.js"),
  ];
  for (const name of oldNames) {
    const oldCache = await env.caches.open(name);
    await oldCache.put(`${TEST_ORIGIN}/`, new Response("<h1>old-shell</h1>", { headers: { "content-type": "text/html" } }));
    await oldCache.put(`${TEST_ORIGIN}/assets/index-v0.js`, new Response("console.log('boot-v0')"));
  }
  const controller = createBoardServiceWorkerController(env.host, NEW_VERSION);
  expect(oldNames).not.toContain(controller.cacheName);

  await controller.handleInstall();
  await controller.handleActivate();

  expect(await env.caches.keys()).toEqual([controller.cacheName]);
  expect(await (await env.caches.match(`${TEST_ORIGIN}/`))?.text()).toContain("<h1>orca-board-v1</h1>");
  expect(await env.caches.match(`${TEST_ORIGIN}/assets/index-v0.js`)).toBeUndefined();
  env.setOffline(true);
  const offlineNav = await navigateAndSettle(controller, "/");
  const offlineHtml = await offlineNav?.text();
  expect(offlineHtml).toContain("<h1>orca-board-v1</h1>");
  expect(offlineHtml).not.toContain("old-shell");
});

it("AC2：同一 cacheName 下导航拿到新 HTML 后，缓存的 / 换成新 HTML，旧 HTML 引用的失效资产被清掉", async () => {
  const routes = makeRoutes();
  const env = createRecordingHost(routes);
  const controller = createBoardServiceWorkerController(env.host, NEW_VERSION);
  await controller.handleInstall();
  await controller.handleActivate();
  const cache = await env.caches.open(controller.cacheName);
  expect(await cachedPaths(cache)).toEqual(expect.arrayContaining(["/assets/index-v1.css", "/assets/index-v1.js", "/apple-touch-icon.png"]));

  putShellVersion(routes, "v2", { withAppleIcon: false });
  const onlineNav = await navigateAndSettle(controller, "/");
  expect(await onlineNav?.text()).toContain("<h1>orca-board-v2</h1>");

  expect(await (await cache.match(`${TEST_ORIGIN}/`))?.text()).toContain("<h1>orca-board-v2</h1>");
  const paths = await cachedPaths(cache);
  expect(paths).toEqual(expect.arrayContaining(["/", "/assets/index-v2.css", "/assets/index-v2.js", "/manifest.webmanifest"]));
  expect(paths.filter((p) => ["/assets/index-v1.css", "/assets/index-v1.js", "/apple-touch-icon.png"].includes(p))).toEqual([]);
  env.setOffline(true);
  expect(await (await navigateAndSettle(controller, "/"))?.text()).toContain("<h1>orca-board-v2</h1>");
});
