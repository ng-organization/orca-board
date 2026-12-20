// @vitest-environment happy-dom
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runInThisContext } from "node:vm";
import { userEvent } from "@testing-library/user-event";
import { build } from "vite";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { createBoardServiceWorkerController } from "./service-worker.ts";

// 验收 #958：分清「根本连不上电脑（比如手机上的 Tailscale 断了）」「连上了电脑但慢网还在下载」「连上了电脑但脚本或后台出错」。
// 照发布方式用 vite 打包 apps/board，在 happy-dom 里先跑产物里的兜底脚本，再插入主脚本标签：HTML 插入的脚本 happy-dom 不会去加载，
// 它就一直不发 load / error，等于还在下载。到电脑通不通只由替身回答同源 /health：请求直接失败（抛 TypeError）、回 HTTP 状态码、
// 或一直不回（慢网，直到请求被中止）；离线时把 navigator.onLine 改成 false。
// 只看外面看得到的东西：页面文字、按钮、手指点按后的缓存和刷新、SW 给的导航页；不假设兜底脚本的内部函数名、词条 key 名和探测时机。
//
// 真机核对项（这里测不了，交真机或 iOS 模拟器看）：
// - iPhone 主屏幕看板 App 真把 Tailscale 断开后打开：出现「先看手机上的 Tailscale」提示；连上 Tailscale 后用手指点「重新载入」，看板正常出来；
// - 断连提示在主屏幕独立窗口里铺满不留空、不压状态栏、刘海和底部横条只让一次（iphone-pitfalls #2、#3 的实际样子）；
// - 状态栏保持不透明黑色的实际观感（#8，这里只核对 meta 没改）；
// - Tailscale 正常、真实限速（100 kbps、500 ms 延迟）下超过 10 秒仍在下载时，只看到「正在加载看板…」，不误报断连。

const BOARD_DIR = resolve(import.meta.dirname, "../../..");
const TOKEN_KEY = "orca-board.owner-token";
const TOKEN = `orca_${"c".repeat(43)}`;
const BUCKETS = ["orca-board-shell:2026-12-19:/service-worker.js", "orca-board-shell:2026-12-20:/service-worker.js"] as const;

type Lang = "zh" | "en";
interface Copy { readonly unreachable: readonly RegExp[]; readonly slow: RegExp; readonly failed: RegExp; readonly reload: RegExp }
const COPY: Readonly<Record<Lang, Copy>> = {
  zh: {
    unreachable: [/(?:连不上|连接不上|无法连接|没连上|连不到)[^。]*电脑|电脑[^。]*(?:连不上|连接不上|无法连接|没连上|连不到)/u, /手机/u, /Tailscale/u],
    slow: /正在加载看板/u, failed: /看板未完成加载/u, reload: /重新载入/u,
  },
  en: {
    unreachable: [/\b(?:can(?:not|'t|’t)|unable to|could(?:n't|n’t| not)|not able to)\s+(?:reach|connect)/iu, /\b(?:computer|machine|Mac|PC)\b/iu, /\b(?:iPhone|phone)\b/iu, /\bTailscale\b/u],
    slow: /Loading board/iu, failed: /Board failed to load/iu, reload: /\breload\b/iu,
  },
};
const TAILSCALE = /tailscale/iu;
const ANY_RELOAD = /重新载入|\breload\b/iu;

interface Built { readonly dir: string; readonly page: Document; readonly css: string; readonly fallbackSrcs: readonly string[]; readonly mainTag: string }
let built: Built | undefined;
const fromDist = (dir: string, href: string): string => readFileSync(join(dir, href.replace(/^\//u, "")), "utf8");

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "orca-board-958-dist-"));
  await build({ root: BOARD_DIR, logLevel: "silent", build: { outDir: dir, emptyOutDir: true } });
  // 解析产物 index.html 时 happy-dom 会为 <link rel="stylesheet"> 打 NotSupportedError，不影响测试
  const page = new DOMParser().parseFromString(fromDist(dir, "/index.html"), "text/html");
  const main = page.querySelector("script[src^='/assets/index-']");
  const hrefs = [...page.querySelectorAll("link[rel~='stylesheet']")].map((l) => l.getAttribute("href") ?? "").filter((h) => !h.startsWith("/assets/"));
  built = {
    dir, page, mainTag: main?.outerHTML ?? "", css: hrefs.map((href) => fromDist(dir, href)).join("\n"),
    fallbackSrcs: [...page.querySelectorAll("script[src]")].filter((s) => s !== main).map((s) => s.getAttribute("src") ?? ""),
  };
});

function requireBuilt(): Built {
  if (built === undefined) throw new Error("board was not built");
  return built;
}

// —— 页面替身：/health、离线、缓存、刷新、监听清理 ——

/** 同源 /health 的回答：请求直接失败、回某个 HTTP 状态码、或一直不回（直到请求被中止）。 */
type Health = "network-error" | "no-answer" | 200 | 403 | 503;
const undo: Array<() => void> = [];
const reloads: Array<readonly string[]> = [];
let cacheNames = new Set<string>();

/** 页面里 AbortSignal.timeout(ms) 发出的信号和到点时刻（按假时钟）。 */
const timeoutSignals: Array<{ readonly at: number; readonly controller: AbortController }> = [];

function answerHealth(health: Health): void {
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const href = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
    if (new URL(href, location.href).pathname !== "/health") return Promise.resolve(new Response("", { status: 404 }));
    if (health === "network-error") return Promise.reject(new TypeError("Load failed"));
    if (health !== "no-answer") return Promise.resolve(Response.json({ ok: health === 200 }, { status: health }));
    const signal = init?.signal ?? (input instanceof Request ? input.signal : null);
    return new Promise<Response>((...[, reject]) => {
      const abort = (): void => { const reason: unknown = signal?.reason; reject(reason instanceof Error ? reason : new DOMException("Aborted", "AbortError")); };
      if (signal?.aborted === true) abort();
      else signal?.addEventListener("abort", abort);
    });
  });
  // happy-dom 的 AbortSignal.timeout 走真时钟、不跟假时钟；记下到点时刻，由 elapse() 推进假时钟时按时中止，和浏览器里一样
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    timeoutSignals.push({ at: Date.now() + ms, controller });
    return controller.signal;
  });
}

/** 推进假时钟；每 250 毫秒让到点的 AbortSignal.timeout 信号中止一次。 */
async function elapse(ms: number): Promise<void> {
  for (let done = 0; done < ms; done += 250) {
    await vi.advanceTimersByTimeAsync(Math.min(250, ms - done));
    for (const { at, controller } of timeoutSignals) if (!controller.signal.aborted && Date.now() >= at) controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
  }
  await vi.advanceTimersByTimeAsync(0);
}

function fakeCachesAndReload(): void {
  cacheNames = new Set(BUCKETS);
  vi.stubGlobal("caches", {
    keys: () => Promise.resolve([...cacheNames]),
    delete: (name: string) => Promise.resolve(cacheNames.delete(name)),
    has: (name: string) => Promise.resolve(cacheNames.has(name)),
  });
  const record = (): void => { reloads.push([...cacheNames]); };
  const methods = ["reload", "assign", "replace"] as const;
  for (const method of methods) Object.defineProperty(location, method, { configurable: true, value: record });
  vi.spyOn(location, "href", "set").mockImplementation(record);
  undo.push(() => { for (const method of methods) Reflect.deleteProperty(location, method); });
}

/** 兜底脚本每条测试都重跑；它加的监听和 MutationObserver 测完拆掉，免得串到下一条。 */
function removePageListenersAfterTest(): void {
  const listen = vi.spyOn(EventTarget.prototype, "addEventListener");
  const observe = vi.spyOn(MutationObserver.prototype, "observe");
  undo.push(() => {
    for (const [i, [type, listener, options]] of listen.mock.calls.entries()) {
      const target: unknown = listen.mock.contexts[i];
      if (target instanceof EventTarget) target.removeEventListener(type, listener, options);
    }
    for (const observer of observe.mock.contexts) if (observer instanceof MutationObserver) observer.disconnect();
  });
}

afterEach(() => {
  for (const step of undo.splice(0).reverse()) step();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  reloads.length = 0;
  timeoutSignals.length = 0;
  localStorage.clear();
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

/** 打开构建出的页面：兜底脚本先跑，主脚本标签随后出现并一直在下载（不发 load / error、页面不 load）。 */
function openPage(lang: Lang, health: Health, offline = false): HTMLScriptElement {
  const b = requireBuilt();
  vi.useFakeTimers();
  fakeCachesAndReload();
  answerHealth(health);
  if (offline) {
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => false });
    undo.push(() => { Reflect.deleteProperty(navigator, "onLine"); });
  }
  localStorage.setItem(TOKEN_KEY, TOKEN);
  if (lang === "en") localStorage.setItem("orca-board.locale", "en");
  document.documentElement.lang = b.page.documentElement.lang;
  const viewport = b.page.querySelector("meta[name='viewport']")?.getAttribute("content") ?? "";
  document.head.innerHTML = `<meta name="viewport" content="${viewport}"><style>${b.css}</style>`;
  document.body.innerHTML = b.page.body.innerHTML;
  removePageListenersAfterTest();
  for (const src of b.fallbackSrcs) runInThisContext(fromDist(b.dir, src), { filename: src });
  document.head.insertAdjacentHTML("beforeend", b.mainTag);
  const mainScript = document.head.querySelector<HTMLScriptElement>("script[src^='/assets/index-']");
  if (mainScript === null) throw new Error("main script tag missing");
  return mainScript;
}

// —— 只看看板根节点之外、看得见的东西 ——

const styleHides = (node: Element): boolean => getComputedStyle(node).display === "none" || getComputedStyle(node).visibility === "hidden";
function visible(el: Element): boolean {
  for (let node: Element | null = el; node !== null; node = node.parentElement) if (styleHides(node)) return false;
  return el.isConnected && el.closest("[hidden], [aria-hidden='true']") === null;
}

const notBoard = (el: Element): boolean => el.closest("#orca-board-root") === null;
const ownText = (el: Element): string => [...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent ?? "").join("");
const textHolders = (): Element[] => [...document.body.querySelectorAll("*")].filter((el) => notBoard(el) && visible(el) && ownText(el).trim() !== "");
const pageText = (): string => textHolders().map(ownText).join(" ");

function controlsNamed(name: RegExp): HTMLElement[] {
  return [...document.body.querySelectorAll<HTMLElement>("button, a[href], [role='button']")]
    .filter((el) => notBoard(el) && visible(el) && name.test(`${el.textContent} ${el.getAttribute("aria-label") ?? ""}`));
}

/** 断连提示的文字都在、且不是慢网提示；返回看得见的「重新载入」按钮（没有就是 undefined）。 */
function readUnreachableNotice(lang: Lang): HTMLElement | undefined {
  const text = pageText();
  for (const pattern of COPY[lang].unreachable) expect(text, `断连提示要有 ${String(pattern)}`).toMatch(pattern);
  expect(text, "不是慢网正在加载").not.toMatch(COPY[lang].slow);
  return controlsNamed(COPY[lang].reload)[0];
}

async function tapReloadWithFinger(button: HTMLElement | undefined): Promise<void> {
  if (button === undefined) throw new Error("no reload button to tap");
  const finger = userEvent.setup({ advanceTimers: vi.advanceTimersByTime.bind(vi) });
  await finger.pointer({ keys: "[TouchA]", target: button });
  await elapse(5_000);
  expect(reloads.length, "点了以后刷新页面（location.reload / replace / assign / href）").toBeGreaterThan(0);
  expect(reloads[0]?.filter((name) => name.startsWith("orca-board-shell:")), "刷新时 orca-board-shell:* 已清空").toEqual([]);
  expect(localStorage.getItem(TOKEN_KEY), "配对凭证 orca-board.owner-token 原样保留").toBe(TOKEN);
}

const LANGS = ["zh", "en"] as const;
const UNREACHABLE_WAYS = [
  { way: "/health 请求直接失败（TypeError）", health: "network-error", offline: false },
  { way: "手机离线（navigator.onLine === false，/health 不回）", health: "no-answer", offline: true },
] as const;
const byLang = <T extends object>(rows: readonly T[]): Array<T & { readonly lang: Lang }> => rows.flatMap((row) => LANGS.map((lang) => ({ ...row, lang })));

// —— 标准 1 ——

it.each(byLang(UNREACHABLE_WAYS))(
  "标准 1 场景 A：主脚本触发 error、$way：显示连不上电脑、先看手机上的 Tailscale 是否已连接的提示和「重新载入」；手指点按钮先清 orca-board-shell:* 再刷新、保留配对凭证（$lang）",
  async ({ lang, health, offline }) => {
    const mainScript = openPage(lang, health, offline);
    mainScript.dispatchEvent(new Event("error"));
    await elapse(8_000);

    const button = readUnreachableNotice(lang);
    expect(button, "看得见的「重新载入」按钮").toBeDefined();
    await tapReloadWithFinger(button);
  },
);

it.each(byLang(UNREACHABLE_WAYS))(
  "标准 1 场景 B：主脚本还在下载（没 load / error、页面没 load）、过了 10 秒时 $way：不当成慢网加载中，显示 Tailscale 断连提示和「重新载入」（$lang）",
  async ({ lang, health, offline }) => {
    openPage(lang, health, offline);
    await elapse(15_000);

    const button = readUnreachableNotice(lang);
    expect(button, "看得见的「重新载入」按钮").toBeDefined();
    await tapReloadWithFinger(button);
  },
);

// —— 标准 2 ——

it.each(byLang([
  { answer: "回 HTTP 200", health: 200, ms: 11_000 }, { answer: "回 HTTP 200", health: 200, ms: 40_000 },
  { answer: "慢网一直不回、超时也没抛网络错", health: "no-answer", ms: 15_000 }, { answer: "慢网一直不回、超时也没抛网络错", health: "no-answer", ms: 40_000 },
] as const))("标准 2：主脚本还在下载、/health $answer，过了 $ms 毫秒：显示「正在加载看板…」，不提 Tailscale、不报「看板未完成加载」、没有「重新载入」；挂进 #orca-board-root 后提示立刻消失（$lang）", async ({ lang, health, ms }) => {
  openPage(lang, health);
  await elapse(ms);
  const text = pageText();
  expect(text, "慢网正在加载").toMatch(COPY[lang].slow);
  expect(text, "不误指 Tailscale 断开").not.toMatch(TAILSCALE);
  expect(text, "不误报未完成加载").not.toMatch(COPY[lang].failed);
  expect(controlsNamed(ANY_RELOAD).map((el) => el.outerHTML), "看得见的「重新载入」/「Reload」").toEqual([]);

  // 主脚本下载完、执行：照 index.ts 把看板挂进 #orca-board-root（兜底脚本只看得到根节点下多了内容）
  document.getElementById("orca-board-root")?.append(Object.assign(document.createElement("main"), { textContent: "board" }));
  await elapse(100);
  expect(pageText(), "挂载后慢网提示已撤掉").not.toMatch(COPY[lang].slow);
  await elapse(130_000);
  expect(pageText(), "挂载后也不冒出断连或失败提示").not.toMatch(new RegExp(`${TAILSCALE.source}|${COPY[lang].failed.source}|${COPY[lang].slow.source}`, "iu"));
  expect(controlsNamed(ANY_RELOAD).map((el) => el.outerHTML)).toEqual([]);
});

// —— 标准 3 ——

it.each(byLang([{ health: 200 }, { health: 403 }, { health: 503 }] as const))(
  "标准 3：主脚本触发 error、/health 回 HTTP $health（电脑连得上）：显示「看板未完成加载」+「重新载入」，不误指 Tailscale 断开（$lang）",
  async ({ lang, health }) => {
    const mainScript = openPage(lang, health);
    mainScript.dispatchEvent(new Event("error"));
    await elapse(8_000);

    const text = pageText();
    expect(text, "失败态说明").toMatch(COPY[lang].failed);
    expect(text, "不误指 Tailscale 断开").not.toMatch(TAILSCALE);
    expect(text, "不是慢网正在加载").not.toMatch(COPY[lang].slow);
    expect(controlsNamed(COPY[lang].reload).length, "看得见的「重新载入」按钮").toBeGreaterThan(0);
  },
);

// —— 标准 4 ——

function px(value: string, fontPx: number): number | null {
  const m = /^(\d*\.?\d+)(px|rem|em)$/u.exec(value.trim());
  return m === null ? null : Number(m[1]) * (m[2] === "px" ? 1 : m[2] === "rem" ? 16 : fontPx);
}

/** 没有排版引擎：按声明估算手指能点到的高度，取 min-height / height 与「行高 + 上下 padding + 上下边框」里较大的。 */
function fingerHeight(el: Element): number {
  const s = getComputedStyle(el);
  const font = px(s.fontSize, 16) ?? 16;
  const unitless = s.lineHeight.trim() !== "" && Number.isFinite(Number(s.lineHeight)) ? Number(s.lineHeight) * font : font * 1.2;
  const box = [s.paddingTop, s.paddingBottom, s.borderTopWidth, s.borderBottomWidth].reduce((sum, v) => sum + (px(v, font) ?? 0), 0);
  return Math.max(px(s.minHeight, font) ?? 0, px(s.height, font) ?? 0, (px(s.lineHeight, font) ?? unitless) + box);
}

const tooSmall = (): string[] => textHolders().filter((el) => (px(getComputedStyle(el).fontSize, 16) ?? 0) < 14).map((el) => `${el.tagName}「${ownText(el).trim()}」${getComputedStyle(el).fontSize}`);
const cssRules = (css: string): Array<{ readonly selector: string; readonly body: string }> =>
  [...css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)].map((m) => ({ selector: (m[1] ?? "").trim(), body: m[2] ?? "" })).filter((r) => !r.selector.startsWith("@"));

/** 从每个看得见的文字元素往上到 <html>，数有几层元素吃到了 env(safe-area-inset-<边>)（同一层多条规则只算一次，伪元素不算）。 */
function safeAreaLayers(css: string, edge: string): number {
  const eating = cssRules(css).filter((r) => !r.selector.includes("::") && r.body.split(";").some((d) => !d.trim().startsWith("--") && d.includes(`safe-area-inset-${edge}`)));
  const layers = (el: Element): number => {
    let count = 0;
    for (let node: Element | null = el; node !== null; node = node.parentElement) count += eating.some((r) => node.matches(r.selector)) ? 1 : 0;
    return count;
  };
  return Math.max(0, ...textHolders().map(layers));
}

it.each(byLang([{ notice: "Tailscale 断连提示", health: "network-error" }, { notice: "慢网正在加载提示", health: 200 }] as const))(
  "标准 4：$notice 在 iPhone 上：文字字号 ≥14px、没有输入框、「重新载入」触控高度 ≥44px、安全区每条边只让一层、100dvh 配 100vh 兜底、viewport-fit=cover、状态栏 black 不变（$lang）",
  async ({ lang, health }) => {
    openPage(lang, health);
    await elapse(15_000);
    const { css, page } = requireBuilt();

    expect(pageText(), "提示确实出来了").toMatch(health === 200 ? COPY[lang].slow : TAILSCALE);
    expect(tooSmall(), "小于 14px 的字").toEqual([]);
    expect([...document.body.querySelectorAll("input, textarea, select, [contenteditable]")].filter((el) => notBoard(el) && visible(el)).length, "提示上没有输入框").toBe(0);
    expect(controlsNamed(ANY_RELOAD).map(fingerHeight).filter((h) => h < 44), "「重新载入」触控高度不足 44px 的").toEqual([]);
    expect(controlsNamed(ANY_RELOAD).length > 0, "断连提示带「重新载入」，慢网提示不带").toBe(health !== 200);
    for (const edge of ["top", "right", "bottom", "left"]) expect(safeAreaLayers(css, edge), `safe-area-inset-${edge} 让了几层`).toBeLessThanOrEqual(1);
    expect(css, "兜底样式用 env(safe-area-inset-*) 让出刘海和底部横条").toContain("env(safe-area-inset-");
    const dvhRules = cssRules(css).filter((r) => r.body.includes("100dvh"));
    expect(dvhRules.length, "兜底样式用了 100dvh").toBeGreaterThan(0);
    expect(dvhRules.filter((r) => !(r.body.search(/\b100vh\b/u) >= 0 && r.body.search(/\b100vh\b/u) < r.body.indexOf("100dvh"))).map((r) => r.selector), "用 100dvh 却没先写 100vh 兜底的规则").toEqual([]);
    expect(page.querySelector("meta[name='viewport']")?.getAttribute("content") ?? "", "viewport-fit=cover").toContain("viewport-fit=cover");
    expect(page.querySelector("meta[name='apple-mobile-web-app-status-bar-style']")?.getAttribute("content"), "状态栏保持不透明 black").toBe("black");
  },
);

const none = <T>(value: T): Promise<T> => Promise.resolve(value);
/** SW 手里什么旧壳都没有：每个桶都是空的。 */
class EmptyCaches implements CacheStorage {
  keys(): Promise<string[]> { return none([]); }
  has(): Promise<boolean> { return none(false); }
  delete(): Promise<boolean> { return none(false); }
  match(): Promise<undefined> { return none(undefined); }
  open(): Promise<Cache> { return none({ match: () => none(undefined), matchAll: () => none([]), keys: () => none([]), add: () => none(undefined), addAll: () => none(undefined), put: () => none(undefined), delete: () => none(false) }); }
}

it("标准 4：SW 给的 Tailscale 断连页套上产物里的兜底样式后，在 iPhone 上文字字号 ≥14px、「重新载入」触控高度 ≥44px、视口 width=device-width 且 viewport-fit=cover", async () => {
  const controller = createBoardServiceWorkerController({
    origin: location.origin, scriptPathname: "/service-worker.js", caches: new EmptyCaches(),
    fetch: () => Promise.reject(new TypeError("Load failed")), skipWaiting: () => Promise.resolve(), claimClients: () => Promise.resolve(),
  });
  const html = await (await controller.handleFetch(new Request(new URL("/", location.origin), { headers: { accept: "text/html" } }), () => undefined))?.text() ?? "";
  const swPage = new DOMParser().parseFromString(html, "text/html");
  document.head.innerHTML = `<style>${requireBuilt().css}</style>`;
  document.body.innerHTML = swPage.body.innerHTML;

  expect(pageText(), "SW 给的是 Tailscale 断连页").toMatch(TAILSCALE);
  expect(tooSmall(), "小于 14px 的字").toEqual([]);
  const links = controlsNamed(ANY_RELOAD);
  expect(links.length, "「重新载入」入口").toBeGreaterThan(0);
  expect(links.map(fingerHeight).filter((h) => h < 44), "触控高度不足 44px 的入口").toEqual([]);
  const viewport = swPage.querySelector("meta[name='viewport']")?.getAttribute("content") ?? "";
  expect(viewport).toContain("width=device-width");
  expect(viewport).toContain("viewport-fit=cover");
});

it("标准 4：构建出的 index.html 没有内联 <script>、<style>、style=、on*=（严格 CSP）", () => {
  const offenders = [...requireBuilt().page.querySelectorAll("*")].flatMap((el) => [
    ...(el.tagName === "STYLE" ? ["<style>"] : []),
    ...(el.tagName === "SCRIPT" && (!el.hasAttribute("src") || el.textContent.trim() !== "") ? [`内联 ${el.outerHTML}`] : []),
    ...[...el.attributes].filter((a) => a.name === "style" || /^on[a-z]+$/u.test(a.name)).map((a) => `${el.tagName.toLowerCase()} ${a.name}=`),
  ]);
  expect(offenders).toEqual([]);
});
