import { expect, it } from "vitest";
import { registerBoardServiceWorker, type ServiceWorkerContainerLike } from "./register-service-worker.ts";
import { createBoardServiceWorkerController, type ServiceWorkerHost } from "./service-worker.ts";

// 验收 #816：标准 1（默认注册固定无哈希的 /service-worker.js）、标准 2（SW 缓存原子性、坏壳拒绝退回）、
// 标准 5（SW 自己给出的错误页带 width=device-width 视口，手机上字不会缩成一团）。
// 只看外面看得到的：register() 收到的地址与参数、CacheStorage 里留下了什么、导航拿到的响应。

const TEST_ORIGIN = ["http:", "", "board.local"].join("/");
const SCRIPT_PATHNAME = "/service-worker.js";
const VERSION = "2026-12-19";
/** 不该出现在任何页面上的 Tailscale 主机名（仓库日志里也要打码）。 */
const SECRET_HOST = ["m1", "tailnet-816", "ts", "net"].join(".");
const SAFARI_NAV_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";

class FakeCache implements Cache {
  private readonly map = new Map<string, Response>();
  private keyOf(req: RequestInfo | URL): string {
    return typeof req === "string" ? req : req instanceof URL ? req.toString() : req.url;
  }
  match(req: RequestInfo | URL): Promise<Response | undefined> { return Promise.resolve(this.map.get(this.keyOf(req))?.clone()); }
  matchAll(): Promise<readonly Response[]> { return Promise.resolve([...this.map.values()].map((r) => r.clone())); }
  async add(req: RequestInfo | URL): Promise<void> { await this.put(this.keyOf(req), new Response("ok")); }
  async addAll(reqs: Iterable<RequestInfo>): Promise<void> { for (const req of reqs) await this.add(req); }
  put(req: RequestInfo | URL, res: Response): Promise<void> { this.map.set(this.keyOf(req), res.clone()); return Promise.resolve(); }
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

interface Route { readonly status: number; readonly body: string; readonly type: string }
type Backend = "up" | 403 | 503 | "network-error";

/** 后台：up 时照 routes 回；403/503 时照 #816 标准 4 的新后台回（导航要 HTML 给错误页，其余给 JSON）；或整条网络断。 */
function createHost(routes: Map<string, Route>): { readonly host: ServiceWorkerHost; readonly caches: FakeCacheStorage; setBackend(next: Backend): void } {
  const caches = new FakeCacheStorage();
  let backend: Backend = "up";
  const host: ServiceWorkerHost = {
    origin: TEST_ORIGIN, scriptPathname: SCRIPT_PATHNAME, caches,
    fetch(input, init) {
      const req = input instanceof Request ? new Request(input, init) : new Request(new URL(String(input), TEST_ORIGIN), init);
      if (backend === "network-error") return Promise.reject(new TypeError(`Load failed: ${SECRET_HOST}`));
      if (backend !== "up") {
        const wantsHtml = (req.headers.get("accept") ?? "").includes("text/html");
        return Promise.resolve(wantsHtml
          ? new Response('<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width"></head><body><p>看板暂时连不上 Board is unavailable</p><a href="/">重新载入 Reload</a></body></html>', { status: backend, headers: { "content-type": "text/html; charset=utf-8" } })
          : new Response(JSON.stringify({ code: backend === 403 ? "FORBIDDEN" : "BACKEND_UNAVAILABLE", host: SECRET_HOST }), { status: backend, headers: { "content-type": "application/json" } }));
      }
      const route = routes.get(new URL(req.url).pathname);
      if (route === undefined) return Promise.resolve(new Response("Not Found", { status: 404 }));
      return Promise.resolve(new Response(route.body, { status: route.status, headers: { "content-type": route.type } }));
    },
    skipWaiting: () => Promise.resolve(),
    claimClients: () => Promise.resolve(),
  };
  return { host, caches, setBackend(next) { backend = next; } };
}

function shellHtml(tag: string): string {
  return [
    `<!doctype html><html lang="zh-CN"><head><link rel="stylesheet" href="/assets/index-${tag}.css" />`,
    `<script type="module" src="/assets/index-${tag}.js"></script></head>`,
    `<body><div id="orca-board-root"></div><!-- orca-board-${tag} --></body></html>`,
  ].join("");
}

/** 把 tag 这一版放上后台：首页 200，CSS 200，入口 JS 回 jsStatus（升级、重启夹在 HTML 与 JS 之间时会是 403/404/503）。 */
function putVersion(routes: Map<string, Route>, tag: string, jsStatus = 200): void {
  routes.set("/", { status: 200, body: shellHtml(tag), type: "text/html" });
  routes.set(`/assets/index-${tag}.css`, { status: 200, body: `body{--v:${tag}}`, type: "text/css" });
  routes.set(`/assets/index-${tag}.js`, jsStatus === 200
    ? { status: 200, body: `console.log("${tag}")`, type: "text/javascript" }
    : { status: jsStatus, body: "{}", type: "application/json" });
}

type Controller = ReturnType<typeof createBoardServiceWorkerController>;

async function fetchThroughWorker(controller: Controller, path: string, background: Array<Promise<unknown>>, accept?: string): Promise<Response> {
  const init = accept === undefined ? undefined : { headers: { accept } };
  const res = await controller.handleFetch(new Request(`${TEST_ORIGIN}${path}`, init), (task) => { background.push(task); });
  if (res === null) throw new Error(`service worker did not handle ${path}`);
  return res;
}

/** 找到存着首页的那个缓存桶（不假设桶名怎么拼）。 */
async function shellBucket(caches: FakeCacheStorage): Promise<Cache> {
  for (const name of await caches.keys()) {
    const bucket = await caches.open(name);
    if ((await bucket.match(`${TEST_ORIGIN}/`)) !== undefined) return bucket;
  }
  throw new Error("no cache bucket holds the shell index.html");
}

it("标准 1：registerBoardServiceWorker() 默认注册根下固定无哈希的 /service-worker.js，scope 为 /", async () => {
  const calls: Array<{ readonly scriptURL: string; readonly scope: string | undefined }> = [];
  const container: ServiceWorkerContainerLike = {
    controller: null,
    register(scriptURL, options) { calls.push({ scriptURL, scope: options?.scope }); return Promise.resolve({}); },
  };

  const outcome = await registerBoardServiceWorker({ container });

  const registered = calls.map((c) => { const u = new URL(c.scriptURL, TEST_ORIGIN); return `${u.pathname}${u.search} scope=${String(c.scope)}`; });
  expect(registered).toEqual(["/service-worker.js scope=/"]);
  expect(outcome.ok).toBe(true);
});

it("标准 2：连续三次升级都卡在入口 JS（403/404/503）后，共享缓存桶里不堆孤儿 CSS/JS，只留缓存首页引用的那套；页面当次仍拿到 200 的 CSS", async () => {
  const routes = new Map<string, Route>();
  putVersion(routes, "v1");
  const env = createHost(routes);
  const controller = createBoardServiceWorkerController(env.host, VERSION);
  await controller.handleInstall();
  await controller.handleActivate();

  const servedCss: string[] = [];
  for (const [tag, jsStatus] of [["v2", 403], ["v3", 404], ["v4", 503]] as const) {
    putVersion(routes, tag, jsStatus);
    const background: Array<Promise<unknown>> = [];
    await fetchThroughWorker(controller, "/", background, SAFARI_NAV_ACCEPT);
    const css = await fetchThroughWorker(controller, `/assets/index-${tag}.css`, background);
    servedCss.push(`${tag} ${String(css.status)} ${await css.text()}`);
    await fetchThroughWorker(controller, `/assets/index-${tag}.js`, background);
    await Promise.allSettled(background);
  }

  expect(servedCss).toEqual(["v2 200 body{--v:v2}", "v3 200 body{--v:v3}", "v4 200 body{--v:v4}"]);
  const bucket = await shellBucket(env.caches);
  const cachedIndex = (await (await bucket.match(`${TEST_ORIGIN}/`))?.text()) ?? "";
  const referenced = new Set([...cachedIndex.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/gu)].map((m) => m[1]));
  const cachedAssets = (await bucket.keys()).map((r) => new URL(r.url).pathname).filter((p) => p.startsWith("/assets/"));
  expect(cachedAssets.filter((p) => !referenced.has(p)), "共享缓存桶里没被缓存首页引用的 /assets/*（孤儿）").toEqual([]);
});

/** 缓存里留下升级竞态的坏壳：首页指向 v4，v4 的 CSS 在，v4 的入口 JS 不在。 */
async function seedBrokenShell(env: ReturnType<typeof createHost>): Promise<void> {
  const bucket = await shellBucket(env.caches);
  await bucket.put(`${TEST_ORIGIN}/`, new Response(shellHtml("v4"), { headers: { "content-type": "text/html" } }));
  await bucket.put(`${TEST_ORIGIN}/assets/index-v4.css`, new Response("body{--v:v4}", { headers: { "content-type": "text/css" } }));
  await bucket.delete(`${TEST_ORIGIN}/assets/index-v4.js`);
}

function hasInlineScript(html: string): boolean {
  return [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/giu)]
    .some((m) => !/\bsrc=/iu.test(m[1] ?? "") || (m[2] ?? "").trim() !== "");
}

/** 每条：页面若「有这个毛病」则为 true。 */
const ERROR_PAGE_PROBLEMS: ReadonlyArray<readonly [string, (html: string, contentType: string) => boolean]> = [
  ["content-type 不是 HTML", (...[, type]) => !type.toLowerCase().includes("text/html")],
  ["退回了缺入口 JS 的残缺首页（注定全黑）", (html) => html.includes("index-v4.js") || html.includes("orca-board-v4")],
  ["没有看得懂的中文或英文提示文字", (html) => {
    const text = html.replace(/<[^>]*>/gu, " ");
    return !/\p{Script=Han}{4,}/u.test(text) && !/[A-Za-z]+(?:\s+[A-Za-z]+){2,}/u.test(text);
  }],
  ["没有重新载入入口（<a href=\"/\">、按钮或表单）", (html) => !/<a\b[^>]*\bhref=["']\/["']|<button\b|<form\b/iu.test(html)],
  ["没有「重新载入 / Reload」字样", (html) => !/重新载入|reload/iu.test(html)],
  ["有内联 <script>", hasInlineScript],
  ["有内联事件处理属性 on*=", (html) => /<[a-z][^>]*\son[a-z]+\s*=/iu.test(html)],
  ["把上游错误细节（主机名）带进了页面", (html) => html.includes(SECRET_HOST) || html.includes("tailnet")],
  ["标准 5：缺 width=device-width 视口，iPhone 上字会缩小", (html) => !/<meta\b[^>]*name=["']viewport["'][^>]*width=device-width/iu.test(html)],
];

function describeErrorPage(status: number, contentType: string, html: string): readonly string[] {
  return ERROR_PAGE_PROBLEMS.filter(([, hasProblem]) => hasProblem(html, contentType)).map(([label]) => `status ${String(status)}: ${label}`);
}

it.each([403, 503, "network-error"] as const)(
  "标准 2/5：缓存首页缺入口 JS 且后台 %s 时，导航不退回残缺首页，而是给可读的错误 HTML（中文提示、重新载入入口、无内联脚本、不带上游细节）；整套壳都在缓存时照旧退回缓存首页",
  async (backend) => {
    const routes = new Map<string, Route>();
    putVersion(routes, "v1");
    const env = createHost(routes);
    const controller = createBoardServiceWorkerController(env.host, VERSION);
    await controller.handleInstall();
    await controller.handleActivate();
    env.setBackend(backend);

    const intact = await fetchThroughWorker(controller, "/", [], SAFARI_NAV_ACCEPT);
    expect(await intact.text(), "整套 v1 壳都在缓存：照旧退回缓存首页").toContain("orca-board-v1");

    await seedBrokenShell(env);
    const res = await fetchThroughWorker(controller, "/", [], SAFARI_NAV_ACCEPT);
    expect(describeErrorPage(res.status, res.headers.get("content-type") ?? "", await res.text())).toEqual([]);
  },
);
