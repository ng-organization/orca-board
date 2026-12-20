import { expect, it } from "vitest";
import { createBoardServiceWorkerController, type ServiceWorkerHost } from "./service-worker.ts";

// 验收 #958 标准 1 场景 C：Service Worker 手里没有完整的旧壳、导航请求 fetch("/") 直接抛网络错误（TypeError，
// 比如手机上的 Tailscale 断了）时，给的错误页要说清「连不上电脑，先看手机上的 Tailscale 是否已连接」（中英双语），
// 带 <a href="/"> 重新载入入口、无内联脚本、不泄露主机名、带 width=device-width 视口；上游回 HTTP 403/503 时说明电脑连得上，
// 错误页不能误指 Tailscale 断开。只看 handleFetch 给出的导航响应，不看内部函数名和词条 key 名。

const ORIGIN = ["http:", "", "board.local"].join("/");
/** 不该出现在任何页面上的 Tailscale 主机名（仓库日志里也要打码）。 */
const HIDDEN_HOST = ["m3", "tailnet-958", "ts", "net"].join(".");
const NAV_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";

const UNREACHABLE_ZH: readonly RegExp[] = [
  /(?:连不上|连接不上|无法连接|没连上|连不到)[^。]*电脑|电脑[^。]*(?:连不上|连接不上|无法连接|没连上|连不到)/u, /手机/u, /Tailscale/u,
];
const UNREACHABLE_EN: readonly RegExp[] = [
  /\b(?:can(?:not|'t|’t)|unable to|could(?:n't|n’t| not)|not able to)\s+(?:reach|connect)/iu,
  /\b(?:computer|machine|Mac|PC)\b/iu, /\b(?:iPhone|phone)\b/iu, /\bTailscale\b/u,
];

/** 只记响应、不做别的的内存缓存桶；按 URL 存取。 */
class MemoryCache implements Cache {
  private readonly byUrl = new Map<string, Response>();
  private static urlOf(request: RequestInfo | URL): string {
    return request instanceof Request ? request.url : String(request);
  }
  put(request: RequestInfo | URL, response: Response): Promise<void> {
    this.byUrl.set(MemoryCache.urlOf(request), response.clone());
    return Promise.resolve();
  }
  match(request: RequestInfo | URL): Promise<Response | undefined> { return Promise.resolve(this.byUrl.get(MemoryCache.urlOf(request))?.clone()); }
  delete(request: RequestInfo | URL): Promise<boolean> { return Promise.resolve(this.byUrl.delete(MemoryCache.urlOf(request))); }
  keys(): Promise<readonly Request[]> { return Promise.resolve([...this.byUrl.keys()].map((url) => new Request(url))); }
  matchAll(): Promise<readonly Response[]> { return Promise.resolve([...this.byUrl.values()].map((res) => res.clone())); }
  add(): Promise<void> { return Promise.reject(new Error("Cache.add is not used here")); }
  addAll(): Promise<void> { return Promise.reject(new Error("Cache.addAll is not used here")); }
}

class MemoryCacheStorage implements CacheStorage {
  private readonly named = new Map<string, MemoryCache>();
  open(name: string): Promise<Cache> {
    const bucket = this.named.get(name) ?? new MemoryCache();
    this.named.set(name, bucket);
    return Promise.resolve(bucket);
  }
  keys(): Promise<string[]> { return Promise.resolve([...this.named.keys()]); }
  has(name: string): Promise<boolean> { return Promise.resolve(this.named.has(name)); }
  delete(name: string): Promise<boolean> { return Promise.resolve(this.named.delete(name)); }
  match(): Promise<Response | undefined> { return Promise.resolve(undefined); }
}

/** 到电脑这一路：整条请求直接失败（TypeError），或电脑连得上但后台回 403 / 503（JSON，SW 得自己出错误页）。 */
type Upstream = "network-error" | 403 | 503;
/** SW 手里的旧壳：一个都没有，或只剩缺入口 JS 的残缺首页（升级竞态留下的）。 */
type CachedShell = "nothing-cached" | "broken-shell";

async function navigateWhile(upstream: Upstream, cached: CachedShell): Promise<{ readonly status: number; readonly type: string; readonly html: string }> {
  const caches = new MemoryCacheStorage();
  const host: ServiceWorkerHost = {
    origin: ORIGIN, scriptPathname: "/service-worker.js", caches,
    fetch: () => (upstream === "network-error"
      ? Promise.reject(new TypeError(`Load failed: ${HIDDEN_HOST}`))
      : Promise.resolve(Response.json({ code: upstream === 403 ? "FORBIDDEN" : "BACKEND_UNAVAILABLE", host: HIDDEN_HOST }, { status: upstream }))),
    skipWaiting: () => Promise.resolve(),
    claimClients: () => Promise.resolve(),
  };
  const controller = createBoardServiceWorkerController(host, "2026-12-20");
  if (cached === "broken-shell") {
    const bucket = await caches.open(controller.cacheName);
    const brokenIndex = '<!doctype html><html lang="zh-CN"><head><link rel="stylesheet" href="/assets/index-v9.css" /><script type="module" src="/assets/index-v9.js"></script></head><body><div id="orca-board-root"></div><!-- shell-v9 --></body></html>';
    await bucket.put(`${ORIGIN}/`, new Response(brokenIndex, { headers: { "content-type": "text/html" } }));
    await bucket.put(`${ORIGIN}/assets/index-v9.css`, new Response("body{}", { headers: { "content-type": "text/css" } }));
  }
  const background: Array<Promise<unknown>> = [];
  const pending = controller.handleFetch(new Request(`${ORIGIN}/`, { headers: { accept: NAV_ACCEPT } }), (task) => { background.push(task); });
  if (pending === null) throw new Error("service worker did not handle the navigation");
  const res = await pending;
  await Promise.allSettled(background);
  return { status: res.status, type: res.headers.get("content-type") ?? "", html: await res.text() };
}

const visibleText = (html: string): string => html.replace(/<[^>]*>/gu, " ").replace(/\s+/gu, " ");

it.each(["nothing-cached", "broken-shell"] as const)(
  "标准 1 场景 C：SW 没有完整旧壳（%s）、导航 fetch(\"/\") 直接抛 TypeError 时，错误页中英双语提示连不上电脑、先看手机上的 Tailscale 是否已连接，带 <a href=\"/\"> 重新载入入口、无内联脚本、不泄露主机名、带 width=device-width 视口",
  async (cached) => {
    const page = await navigateWhile("network-error", cached);
    const text = visibleText(page.html);

    expect(page.type.toLowerCase(), "content-type").toContain("text/html");
    expect(page.html, "没退回残缺旧壳").not.toContain("shell-v9");
    for (const pattern of UNREACHABLE_ZH) expect(text, `中文断连提示要有 ${String(pattern)}`).toMatch(pattern);
    for (const pattern of UNREACHABLE_EN) expect(text, `英文断连提示要有 ${String(pattern)}`).toMatch(pattern);
    const reloadLinks = [...page.html.matchAll(/<a\b[^>]*\bhref=(["'])\/\1[^>]*>([\s\S]*?)<\/a>/giu)].map((m) => visibleText(m[2] ?? ""));
    expect(reloadLinks.some((label) => /重新载入/u.test(label) && /\breload\b/iu.test(label)), `<a href="/"> 重新载入 / Reload 入口：${JSON.stringify(reloadLinks)}`).toBe(true);
    const inlineScripts = [...page.html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/giu)].filter((m) => !/\bsrc=/iu.test(m[1] ?? "") || (m[2] ?? "").trim() !== "");
    expect(inlineScripts.map((m) => m[0]), "内联 <script>").toEqual([]);
    expect(page.html, "内联事件处理属性 on*=").not.toMatch(/<[a-z][^>]*\son[a-z]+\s*=/iu);
    expect(page.html, "上游错误细节（主机名）").not.toContain(HIDDEN_HOST);
    expect(page.html, "上游错误细节（tailnet）").not.toContain("tailnet");
    expect(page.html, "width=device-width 视口").toMatch(/<meta\b[^>]*name=["']viewport["'][^>]*width=device-width/iu);
  },
);

it.each([
  { upstream: 403, cached: "nothing-cached" }, { upstream: 503, cached: "nothing-cached" },
  { upstream: 403, cached: "broken-shell" }, { upstream: 503, cached: "broken-shell" },
] as const)("标准 1 场景 C：上游回 HTTP $upstream（电脑连得上）、SW 没有完整旧壳（$cached）时，错误页不误指 Tailscale 断开", async ({ upstream, cached }) => {
  const page = await navigateWhile(upstream, cached);

  expect(page.type.toLowerCase(), "content-type").toContain("text/html");
  expect(page.html, "没退回残缺旧壳").not.toContain("shell-v9");
  expect(visibleText(page.html), "不提 Tailscale").not.toMatch(/tailscale/iu);
  expect(page.html, "上游错误细节（主机名）").not.toContain(HIDDEN_HOST);
});
