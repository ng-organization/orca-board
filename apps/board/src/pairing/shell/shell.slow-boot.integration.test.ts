// @vitest-environment happy-dom
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runInThisContext } from "node:vm";
import { userEvent } from "@testing-library/user-event";
import { act } from "react";
import { build } from "vite";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { mountBoardApp } from "../../mount.tsx";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { createBrowserCredentialStore } from "./auth.ts";

// 验收 #954：慢网下主脚本还在下载时，启动保护显示「正在加载」而不是「看板未完成加载」，也不放会打断下载的「重新载入」。
// 照发布方式用 vite 打包 apps/board，在 happy-dom 里照页面顺序跑产物里的兜底脚本：兜底脚本在 <head> 最前面先跑，
// 随后才解析出主脚本标签 <script type="module" src="/assets/index-…">。主脚本标签用 HTML 插入，happy-dom 不会去加载它，
// 也就一直不发 load / error，等于还在下载；module 脚本没执行完前 DOMContentLoaded 和 window load 都不会来，这里也不发。
// 只看外面看得到的东西：页面文字、按钮、缓存和导航，不假设兜底脚本的内部函数名和词条 key 名。
//
// 真机核对项（这里测不了，交真机或 iOS 模拟器看）：
// - iPhone 主屏幕独立窗口里慢网提示的样子：铺满不留空、不压状态栏、刘海和底部横条只让一次（iphone-pitfalls #2、#3）；
// - 状态栏保持不透明黑色的实际观感（#8，这里只核对 meta 没改）；
// - 标准 5：真实浏览器限速 100 kbps、500 ms 延迟下，超过 10 秒仍在下载时看到慢网提示，下完后提示自动消失、看板正常出来，并记下耗时。

const BOARD_DIR = resolve(import.meta.dirname, "../../..");
const OWNER_TOKEN_KEY = "orca-board.owner-token";
const PAIRED_TOKEN = `orca_${"b".repeat(43)}`;
const SHELL_CACHE_NAMES = ["orca-board-shell:2026-12-18:/service-worker.js", "orca-board-shell:2026-12-19:/service-worker.js"] as const;
const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 27_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.3 Mobile/15E148 Safari/604.1";

type Locale = "zh" | "en";
const SLOW_TITLE: Readonly<Record<Locale, RegExp>> = { zh: /正在加载/u, en: /\bLoading\b/u };
const SLOW_REASON: Readonly<Record<Locale, RegExp>> = { zh: /(?:网络|网速)[^。]*慢/u, en: /\bslow\b/iu };
const FAILED: Readonly<Record<Locale, RegExp>> = { zh: /看板未完成加载/u, en: /Board failed to load/iu };
const RELOAD: Readonly<Record<Locale, RegExp>> = { zh: /重新载入/u, en: /\breload\b/iu };
const ANY_RELOAD = /重新载入|\breload\b/iu;

interface BuiltBoard {
  readonly dir: string;
  readonly doc: Document;
  readonly mainScriptMarkup: string;
  readonly fallbackScripts: readonly string[];
  readonly fallbackCss: string;
}
let built: BuiltBoard | null = null;

const readBuilt = (dir: string, path: string): string => readFileSync(join(dir, path.replace(/^\//u, "")), "utf8");

beforeAll(async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  const dir = mkdtempSync(join(tmpdir(), "orca-board-954-dist-"));
  await build({ root: BOARD_DIR, logLevel: "silent", build: { outDir: dir, emptyOutDir: true } });
  // 解析产物 index.html 时 happy-dom 会为两个 <link rel="stylesheet"> 各打一行 NotSupportedError，不影响测试
  const doc = new DOMParser().parseFromString(readBuilt(dir, "index.html"), "text/html");
  const scripts = [...doc.querySelectorAll<HTMLScriptElement>("script[src]")];
  const main = scripts.find((s) => (s.getAttribute("src") ?? "").startsWith("/assets/index-"));
  const sheets = [...doc.querySelectorAll("link[rel~='stylesheet']")].map((l) => l.getAttribute("href") ?? "").filter((h) => !h.startsWith("/assets/"));
  built = { dir, doc, mainScriptMarkup: main?.outerHTML ?? "", fallbackCss: sheets.map((href) => readBuilt(dir, href)).join("\n"),
    fallbackScripts: scripts.filter((s) => s !== main).map((s) => s.getAttribute("src") ?? "") };
});

function board(): BuiltBoard {
  if (built === null) throw new Error("board was not built");
  return built;
}

// —— 页面替身：导航、缓存、监听清理、挂载 ——

/** 每次刷新（reload / replace / assign / href）时缓存里还剩哪些名字。 */
const navigationSnapshots: Array<readonly string[]> = [];
let cacheNames: Set<string> = new Set();
const teardown: Array<() => void> = [];

function fakeNavigationAndCaches(): void {
  cacheNames = new Set(SHELL_CACHE_NAMES);
  vi.stubGlobal("caches", {
    keys: () => Promise.resolve([...cacheNames]), has: (name: string) => Promise.resolve(cacheNames.has(name)),
    delete: (name: string) => Promise.resolve(cacheNames.delete(name)), open: () => Promise.reject(new Error("not used")),
  });
  const snapshot = (): void => { navigationSnapshots.push([...cacheNames]); };
  const loc = window.location;
  for (const name of ["assign", "reload", "replace"] as const) Object.defineProperty(loc, name, { configurable: true, value: snapshot });
  vi.spyOn(loc, "href", "set").mockImplementation(snapshot);
  teardown.push(() => { for (const name of ["assign", "reload", "replace"]) Reflect.deleteProperty(loc, name); });
}

/** 兜底脚本每条测试都重跑一遍；记下它加的监听和 MutationObserver，测完拆掉，免得串到下一条。 */
function recordPageListeners(): void {
  const added = vi.spyOn(EventTarget.prototype, "addEventListener");
  const observed = vi.spyOn(MutationObserver.prototype, "observe");
  teardown.push(() => {
    added.mock.calls.forEach(([type, listener], i) => {
      const target: unknown = added.mock.contexts[i];
      if (target instanceof EventTarget) target.removeEventListener(type, listener);
    });
    for (const observer of observed.mock.contexts) if (observer instanceof MutationObserver) observer.disconnect();
  });
}

afterEach(() => {
  for (const undo of teardown.splice(0).reverse()) undo();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  navigationSnapshots.length = 0;
  window.localStorage.clear();
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

interface SlowPage {
  /** 主脚本标签和 window 上已经发出的 load / error / 运行时错误（下载中应当一个都没有）。 */
  readonly settledEvents: readonly string[];
  readonly mainScript: HTMLScriptElement;
  /** 主脚本下载完：浏览器依次发主脚本 load → DOMContentLoaded → window load。 */
  finishDownload(): void;
}

/** 打开构建出的页面，主脚本一直在下载（不发 load / error、页面不 load、没有运行时错误）。 */
function openSlowPage(locale: Locale): SlowPage {
  const b = board();
  vi.useFakeTimers();
  fakeNavigationAndCaches();
  window.localStorage.setItem(OWNER_TOKEN_KEY, PAIRED_TOKEN);
  if (locale === "en") window.localStorage.setItem("orca-board.locale", "en");
  document.documentElement.setAttribute("lang", b.doc.documentElement.getAttribute("lang") ?? "");
  const viewport = b.doc.querySelector("meta[name='viewport']")?.getAttribute("content") ?? "";
  document.head.innerHTML = `<meta name="viewport" content="${viewport}"><style>${b.fallbackCss}</style>`;
  document.body.innerHTML = b.doc.body.innerHTML;
  recordPageListeners();
  for (const src of b.fallbackScripts) runInThisContext(readBuilt(b.dir, src), { filename: src });
  document.head.insertAdjacentHTML("beforeend", b.mainScriptMarkup);
  const mainScript = document.head.querySelector<HTMLScriptElement>("script[type='module'][src^='/assets/index-']");
  if (mainScript === null) throw new Error("main script tag missing");
  const settledEvents: string[] = [];
  for (const type of ["load", "error"]) mainScript.addEventListener(type, () => { settledEvents.push(`script:${type}`); });
  for (const type of ["load", "error", "unhandledrejection"]) window.addEventListener(type, () => { settledEvents.push(`window:${type}`); });
  const finishDownload = (): void => {
    for (const [target, event] of [[mainScript, new Event("load")], [document, new Event("DOMContentLoaded", { bubbles: true })], [window, new Event("load")]] as const) target.dispatchEvent(event);
  };
  return { settledEvents, mainScript, finishDownload };
}

const mountedBoards: Array<{ unmount(): void }> = [];
afterEach(() => { for (const m of mountedBoards.splice(0)) act(() => { m.unmount(); }); });

/** 主脚本下载完、执行：照 index.ts 的做法把看板挂进 #orca-board-root。 */
async function mountBoardIntoRoot(): Promise<void> {
  const host = document.getElementById("orca-board-root");
  if (host === null) throw new Error("#orca-board-root missing");
  const deviceEnvironment = { platform: "iPhone", userAgent: IPHONE_UA, maxTouchPoints: 5, navigatorStandalone: true, displayModeStandalone: true };
  const notFound = (): Promise<Response> => Promise.resolve(new Response("{}", { status: 404 }));
  const apiBundle = createBoardApiClient({ baseUrl: "http://127.0.0.1:47130", fetch: notFound, getToken: () => null });
  await act(async () => {
    mountedBoards.push(mountBoardApp(host, {
      initialLocale: "zh-CN", serviceWorkerContainer: null, deviceEnvironment, apiBundle,
      credentialStore: createBrowserCredentialStore(window.localStorage),
    }));
    await vi.advanceTimersByTimeAsync(10);
  });
}

// —— 只看看板根节点之外、看得见的东西 ——

function isShown(el: Element): boolean {
  const hiddenHere = (n: Element): boolean => n.hasAttribute("hidden") || n.getAttribute("aria-hidden") === "true"
    || getComputedStyle(n).display === "none" || getComputedStyle(n).visibility === "hidden";
  for (let node: Element | null = el; node !== null; node = node.parentElement) if (hiddenHere(node)) return false;
  return el.isConnected;
}

const outsideBoard = (el: Element): boolean => el.closest("#orca-board-root") === null;

/** 看板根节点之外、看得见的文字元素（直接带非空文字的元素）。 */
function shownTextElements(): readonly Element[] {
  return [...document.body.querySelectorAll("*")].filter((el) => outsideBoard(el) && isShown(el)
    && [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? "").trim() !== ""));
}

function shownText(): string {
  return shownTextElements().map((el) => [...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent ?? "").join("")).join(" ");
}

function shownControls(): readonly HTMLElement[] {
  return [...document.body.querySelectorAll<HTMLElement>("button, [role='button'], a[href]")].filter((el) => outsideBoard(el) && isShown(el));
}

function shownControlsNamed(name: RegExp): readonly HTMLElement[] {
  return shownControls().filter((el) => name.test(`${el.textContent} ${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("title") ?? ""}`));
}

const boardMounted = (): boolean => (document.getElementById("orca-board-root")?.children.length ?? 0) > 0;
const fingerTapper = () => userEvent.setup({ advanceTimers: vi.advanceTimersByTime.bind(vi) });

async function seeSlowNotice(locale: Locale, ms: number): Promise<SlowPage> {
  const page = openSlowPage(locale);
  await vi.advanceTimersByTimeAsync(ms);
  expect(page.settledEvents, "主脚本仍在下载：主脚本和 window 都没发 load / error，也没有运行时错误").toEqual([]);
  expect(boardMounted(), "#orca-board-root 仍为空").toBe(false);
  const text = shownText();
  expect(text, "慢网正在加载的标题").toMatch(SLOW_TITLE[locale]);
  expect(text, "说明网络慢").toMatch(SLOW_REASON[locale]);
  return page;
}

// —— 标准 1 ——

it.each([
  { locale: "zh", ms: 15_000 }, { locale: "zh", ms: 40_000 },
  { locale: "en", ms: 15_000 }, { locale: "en", ms: 40_000 },
] as const)("标准 1：主脚本仍在下载、过了 $ms 毫秒：显示慢网正在加载的说明，不显示「看板未完成加载」，也没有会打断下载的「重新载入」按钮（$locale）", async ({ locale, ms }) => {
  await seeSlowNotice(locale, ms);

  const text = shownText();
  expect(text, "不误报未完成加载").not.toMatch(FAILED.zh);
  expect(text, "不误报未完成加载").not.toMatch(FAILED.en);
  expect(shownControlsNamed(ANY_RELOAD).map((el) => el.outerHTML), "看得见的「重新载入」/「Reload」").toEqual([]);

  // 提示上就算放了别的控件，手指点一遍也不能刷新页面、不能清掉壳缓存
  const tapper = fingerTapper();
  for (const control of shownControls()) await tapper.pointer({ keys: "[TouchA]", target: control });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(navigationSnapshots, "没有触发 location.reload / replace / assign / href").toEqual([]);
  expect([...cacheNames], "orca-board-shell:* 缓存原样保留").toEqual([...SHELL_CACHE_NAMES]);
});

// —— 标准 2 ——

it.each(["zh", "en"] as const)("标准 2：慢网提示出现后主脚本下载完、挂进 #orca-board-root，慢网提示立刻撤掉；之后主脚本 load、页面 load、过了兜底上限也不再冒出任何提示（%s）", async (locale) => {
  const page = await seeSlowNotice(locale, 15_000);

  await mountBoardIntoRoot();
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(boardMounted(), "看板已挂载").toBe(true);
  expect(shownText(), "慢网提示已撤掉").not.toMatch(SLOW_TITLE[locale]);
  expect(shownText(), "慢网提示已撤掉").not.toMatch(SLOW_REASON[locale]);

  page.finishDownload();
  await act(async () => { await vi.advanceTimersByTimeAsync(130_000); });
  expect(boardMounted(), "看板仍在").toBe(true);
  const text = shownText();
  expect(text).not.toMatch(SLOW_TITLE[locale]);
  expect(text).not.toMatch(FAILED[locale]);
  expect(shownControlsNamed(ANY_RELOAD).map((el) => el.outerHTML)).toEqual([]);
});

// —— 标准 3 ——

interface FailurePath {
  readonly label: string;
  readonly settleMs: number;
  readonly trigger: (page: SlowPage) => void;
}
const FAILURE_PATHS: readonly FailurePath[] = [
  { label: "主脚本触发 error 事件", settleMs: 10_000, trigger: (page) => { page.mainScript.dispatchEvent(new Event("error")); } },
  { label: "触发未捕获运行时错误", settleMs: 10_000, trigger: () => { window.dispatchEvent(new ErrorEvent("error", { message: "TypeError: boot failed" })); } },
  { label: "主脚本 load、页面 load 后仍未挂载", settleMs: 10_000, trigger: (page) => { page.finishDownload(); } },
  { label: "超过兜底上限（120 秒）既没报错也没挂载", settleMs: 120_000, trigger: () => undefined },
];

it.each(FAILURE_PATHS.flatMap((path) => (["zh", "en"] as const).map((locale) => ({ ...path, locale }))))(
  "标准 3：慢网提示出现后$label，切到失败态（「看板未完成加载」+「重新载入」）；手指点「重新载入」清 orca-board-shell:* 后刷新、保留 orca-board.owner-token（$locale）",
  async ({ locale, settleMs, trigger }) => {
    const page = await seeSlowNotice(locale, 15_000);

    trigger(page);
    await vi.advanceTimersByTimeAsync(settleMs);
    expect(boardMounted(), "#orca-board-root 仍为空").toBe(false);
    const text = shownText();
    expect(text, "失败态说明").toMatch(FAILED[locale]);
    expect(text, "慢网提示已换下").not.toMatch(SLOW_TITLE[locale]);
    const [button] = shownControlsNamed(RELOAD[locale]);
    expect(button, "看得见的「重新载入」按钮").toBeDefined();
    if (button === undefined) return;

    await fingerTapper().pointer({ keys: "[TouchA]", target: button });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(navigationSnapshots.length, "触发了刷新（location.reload / replace / assign / href）").toBeGreaterThan(0);
    expect(navigationSnapshots[0]?.filter((name) => name.startsWith("orca-board-shell:")), "刷新时 orca-board-shell:* 已清空").toEqual([]);
    expect(window.localStorage.getItem(OWNER_TOKEN_KEY), "配对凭证原样保留").toBe(PAIRED_TOKEN);
  },
);

// —— 标准 4 ——

function cssPx(value: string, emPx = 16): number {
  const m = /^(-?\d*\.?\d+)(px|rem|em)?$/u.exec(value.trim());
  if (m === null) return Number.NaN;
  return Number(m[1]) * (m[2] === "em" ? emPx : m[2] === "rem" ? 16 : 1);
}

function smallText(): readonly string[] {
  return shownTextElements().filter((el) => !(cssPx(getComputedStyle(el).fontSize) >= 14)).map((el) => `${el.tagName}「${el.textContent.trim()}」${getComputedStyle(el).fontSize}`);
}

/** 没有排版引擎：按声明估算手指能点到的高度，取 min-height / height 与「行高 + 上下 padding + 上下边框」里较大的。 */
function tapHeightPx(el: Element): number {
  const style = getComputedStyle(el);
  const fontSize = cssPx(style.fontSize);
  const font = Number.isNaN(fontSize) ? 16 : fontSize;
  const len = (v: string): number => (/[a-z]$/u.test(v.trim()) ? cssPx(v, font) : Number.NaN);
  const lineRaw = len(style.lineHeight);
  const unitless = cssPx(style.lineHeight);
  const line = !Number.isNaN(lineRaw) ? lineRaw : !Number.isNaN(unitless) ? unitless * font : font * 1.2;
  const [minHeight = 0, height = 0, ...box] = [style.minHeight, style.height, style.paddingTop, style.paddingBottom, style.borderTopWidth, style.borderBottomWidth]
    .map((v) => (Number.isNaN(len(v)) ? 0 : len(v)));
  return Math.max(minHeight, height, box.reduce((sum, n) => sum + n, line));
}

interface CssRule { readonly selector: string; readonly decls: ReadonlyArray<readonly [string, string]> }

function cssRules(css: string): readonly CssRule[] {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)].map((m) => ({
    selector: (m[1] ?? "").trim(),
    decls: (m[2] ?? "").split(";").filter((d) => d.includes(":")).map((d) => [d.slice(0, d.indexOf(":")).trim(), d.slice(d.indexOf(":") + 1).trim()] as const),
  }));
}

/** 从每个看得见的文字元素往上到 <html>，数最多有几层规则用到了 env(safe-area-inset-<边>)（伪元素规则不算）。 */
function safeAreaLayers(css: string, edge: string): number {
  const consuming = cssRules(css).filter((r) => !r.selector.includes("::") && r.decls.some(([prop, value]) => !prop.startsWith("--") && value.includes(`safe-area-inset-${edge}`)));
  const layersOf = (start: Element): number => {
    let layers = 0;
    for (let node: Element | null = start; node !== null; node = node.parentElement) if (consuming.some((r) => node.matches(r.selector))) layers += 1;
    return layers;
  };
  return Math.max(0, ...shownTextElements().map(layersOf));
}

it.each(["zh", "en"] as const)("标准 4：慢网提示在 iPhone 上：文字字号 ≥14px、没有输入框、安全区每条边只让一次、100dvh 配 100vh 兜底、viewport-fit=cover、状态栏保持不透明 black（%s）", async (locale) => {
  await seeSlowNotice(locale, 15_000);
  const b = board();

  expect(smallText(), "小于 14px 的字").toEqual([]);
  expect([...document.body.querySelectorAll("input, textarea, select, [contenteditable]")].filter((el) => outsideBoard(el) && isShown(el)).length, "慢网提示上没有输入框（iphone-pitfalls #1 不适用）").toBe(0);
  for (const edge of ["top", "bottom", "left", "right"]) expect(safeAreaLayers(b.fallbackCss, edge), `safe-area-inset-${edge} 让了几层`).toBeLessThanOrEqual(1);
  expect(b.fallbackCss, "兜底样式用 env(safe-area-inset-*) 让出刘海和底部横条").toContain("env(safe-area-inset-");
  expect(b.fallbackCss, "兜底样式用了 100dvh").toContain("100dvh");
  for (const rule of cssRules(b.fallbackCss).filter((r) => r.decls.some(([, v]) => v.includes("100dvh")))) {
    const values = rule.decls.map(([, v]) => v);
    const vh = values.findIndex((v) => /\b100vh\b/u.test(v));
    expect(vh >= 0 && vh < values.findIndex((v) => v.includes("100dvh")), `${rule.selector} 用 100dvh 前先写 100vh 兜底`).toBe(true);
  }
  expect(b.doc.querySelector("meta[name='viewport']")?.getAttribute("content") ?? "").toContain("viewport-fit=cover");
  expect(b.doc.querySelector("meta[name='apple-mobile-web-app-status-bar-style']")?.getAttribute("content"), "状态栏保持不透明 black").toBe("black");
});

it.each(["zh", "en"] as const)("标准 4：慢网转失败后，「重新载入」按钮手指触控高度 ≥44px、失败态文字字号 ≥14px（%s）", async (locale) => {
  const page = await seeSlowNotice(locale, 15_000);
  page.mainScript.dispatchEvent(new Event("error"));
  await vi.advanceTimersByTimeAsync(10_000);

  const [button] = shownControlsNamed(RELOAD[locale]);
  expect(button, "看得见的「重新载入」按钮").toBeDefined();
  if (button === undefined) return;
  expect(tapHeightPx(button), "按钮触控高度（px）").toBeGreaterThanOrEqual(44);
  expect(smallText(), "小于 14px 的字").toEqual([]);
});

it("标准 4：构建出的 index.html 没有内联 <script>、<style>、style=、on*=（严格 CSP）", () => {
  const { doc } = board();
  const inlineScripts = [...doc.querySelectorAll("script")].filter((s) => !s.hasAttribute("src") || s.textContent.trim() !== "");
  expect(inlineScripts.map((s) => s.outerHTML), "内联 <script>").toEqual([]);
  expect(doc.querySelectorAll("style").length, "内联 <style>").toBe(0);
  const inlineAttrs = [...doc.querySelectorAll("*")].flatMap((el) => [...el.attributes].filter((a) => a.name === "style" || /^on[a-z]+$/u.test(a.name)).map((a) => `${el.tagName} ${a.name}`));
  expect(inlineAttrs, "style= / on*= 属性").toEqual([]);
});
