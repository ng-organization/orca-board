// @vitest-environment happy-dom
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runInThisContext } from "node:vm";
import { userEvent } from "@testing-library/user-event";
import { act } from "react";
import { build } from "vite";
import { afterEach, beforeAll, expect, it, vi, type MockInstance } from "vitest";
import { mountBoardApp } from "../../mount.tsx";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { createBrowserCredentialStore } from "./auth.ts";

// 验收 #816：标准 1（构建产物根下是固定无哈希的 service-worker.js）、标准 3（index.html 引入独立于主 bundle 的
// 外置兜底脚本/样式，主 bundle 挂不上时显示看得懂的说明和「重新载入」按钮，按钮清 orca-board-shell:* 缓存后刷新、
// 不删配对凭证，挂载成功后不出现或撤销）、标准 5（兜底提示的触控高度、字号、安全区）。
// 照发布方式用 vite 打包 apps/board，在 happy-dom 里按页面顺序执行产物里的兜底脚本；主 JS 失败用 happy-dom 自己的
// 脚本加载失败（error 事件，复现里 403/404/503 在浏览器上都是这一个事件），不假设兜底脚本的文件名和源码放哪。

const BOARD_DIR = resolve(import.meta.dirname, "../../..");
const OWNER_TOKEN_KEY = "orca-board.owner-token";
const LOCALE_KEY = "orca-board.locale";
const TOKEN = `orca_${"a".repeat(43)}`;
const WAIT_MS = 60_000;
const OLD_SHELL = "orca-board-shell:2026-12-01:/assets/service-worker-abc123.js";
const NEW_SHELL = "orca-board-shell:2026-12-19:/service-worker.js";
const RELOAD_NAME = { zh: /重新载入/u, en: /reload/iu } as const;

interface Dist {
  readonly dir: string; readonly html: string; readonly lang: string; readonly viewport: string;
  readonly mainScriptSrc: string; readonly fallbackScriptSrcs: readonly string[]; readonly fallbackStyleHrefs: readonly string[];
}
let dist: Dist | null = null;

function attrsOf(html: string, tag: string): ReadonlyArray<ReadonlyMap<string, string>> {
  return [...html.matchAll(new RegExp(`<${tag}\\b([^>]*)>`, "giu"))].map((m) => new Map(
    [...(m[1] ?? "").matchAll(/([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu)]
      .map((a) => [(a[1] ?? "").toLowerCase(), a[2] ?? a[3] ?? a[4] ?? ""] as const),
  ));
}

beforeAll(async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  const dir = mkdtempSync(join(tmpdir(), "orca-board-816-dist-"));
  await build({ root: BOARD_DIR, logLevel: "silent", build: { outDir: dir, emptyOutDir: true } });
  const html = readFileSync(join(dir, "index.html"), "utf8");
  const scriptSrcs = attrsOf(html, "script").map((a) => a.get("src") ?? "").filter((s) => s !== "");
  const styleHrefs = attrsOf(html, "link").filter((a) => (a.get("rel") ?? "").split(/\s+/u).includes("stylesheet")).map((a) => a.get("href") ?? "");
  dist = {
    dir, html,
    lang: attrsOf(html, "html")[0]?.get("lang") ?? "",
    viewport: attrsOf(html, "meta").find((a) => a.get("name") === "viewport")?.get("content") ?? "",
    mainScriptSrc: scriptSrcs.find((s) => s.startsWith("/assets/index-")) ?? "",
    fallbackScriptSrcs: scriptSrcs.filter((s) => !s.startsWith("/assets/index-")),
    fallbackStyleHrefs: styleHrefs.filter((h) => !h.startsWith("/assets/index-")),
  };
});

function requireDist(): Dist {
  if (dist === null) throw new Error("board was not built");
  return dist;
}

const readDist = (path: string): string => readFileSync(join(requireDist().dir, path.replace(/^\//u, "")), "utf8");

it("标准 1：构建产物根下有打包完整的 service-worker.js，assets/ 下不再有带哈希的 service-worker-*.js，主 bundle 注册的是 /service-worker.js", () => {
  const d = requireDist();
  expect(existsSync(join(d.dir, "service-worker.js")), "dist/service-worker.js").toBe(true);
  const sw = readDist("/service-worker.js");
  expect(sw, "是看板自己的 SW（用 orca-board-shell: 缓存桶）").toContain("orca-board-shell:");
  expect(sw, "没有留下没打包的 TS / 工作区包引用").not.toMatch(/\bfrom\s*["'](?:@orca-board\/|[^"']*\.ts["'])/u);
  const assets = readdirSync(join(d.dir, "assets"));
  expect(assets.filter((name) => name.startsWith("service-worker"))).toEqual([]);
  const bundles = assets.filter((name) => name.endsWith(".js")).map((name) => readDist(`/assets/${name}`)).join("\n");
  expect(bundles).toContain("/service-worker.js");
  expect(bundles).not.toContain("assets/service-worker-");
});

it("标准 3：构建出的 index.html 引入 /assets/ 之外、独立于主 bundle 的兜底脚本和样式，且没有内联 <script>、<style>、style=、on*=", () => {
  const d = requireDist();
  expect(d.mainScriptSrc, "主 bundle").toMatch(/^\/assets\/index-.+\.js$/u);
  expect(d.fallbackScriptSrcs.length, "兜底脚本").toBeGreaterThan(0);
  expect(d.fallbackStyleHrefs.length, "兜底样式").toBeGreaterThan(0);
  for (const src of [...d.fallbackScriptSrcs, ...d.fallbackStyleHrefs]) {
    expect(src, "不放在 /assets/（那里一律 immutable）").not.toMatch(/^\/assets\//u);
    expect(existsSync(join(d.dir, src.replace(/^\//u, ""))), `${src} 在产物里`).toBe(true);
  }
  for (const src of d.fallbackScriptSrcs) expect(readDist(src), `${src} 自成一体，不 import 主 bundle`).not.toMatch(/\bimport\s*[{*(]|\bimport\s+[\w"']/u);
  const inlineScripts = [...d.html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/giu)].filter((m) => !/\bsrc=/iu.test(m[1] ?? "") || (m[2] ?? "").trim() !== "");
  expect(inlineScripts.map((m) => m[0])).toEqual([]);
  expect(d.html).not.toMatch(/<style\b/iu);
  expect(d.html).not.toMatch(/<[a-z][^>]*\s(?:style|on[a-z]+)\s*=/iu);
});

// —— 在 happy-dom 里照页面顺序跑兜底脚本 ——

type MainScript = "load-error" | "loaded" | "absent";
interface PageHooks { readonly beforeLoad?: () => Promise<void>; readonly runtimeError?: boolean }
const navigations: Array<readonly string[]> = [];
let fakeCaches: FakeCacheStorage | null = null;

class FakeCacheStorage {
  readonly names = new Set<string>([OLD_SHELL, NEW_SHELL]);
  keys(): Promise<string[]> { return Promise.resolve([...this.names]); }
  has(name: string): Promise<boolean> { return Promise.resolve(this.names.has(name)); }
  delete(name: string): Promise<boolean> { return Promise.resolve(this.names.delete(name)); }
  open(): Promise<never> { return Promise.reject(new Error("not used")); }
  match(): Promise<undefined> { return Promise.resolve(undefined); }
}

function setHappyDomScriptOutcome(outcome: "error" | "load"): void {
  const api: unknown = Reflect.get(window, "happyDOM");
  const settings: unknown = typeof api === "object" && api !== null ? Reflect.get(api, "settings") : null;
  if (typeof settings !== "object" || settings === null) throw new Error("happy-dom settings unavailable");
  Reflect.set(settings, "handleDisabledFileLoadingAsSuccess", outcome === "load");
}

function interceptNavigation(): void {
  const record = (): void => { navigations.push(fakeCaches === null ? [] : [...fakeCaches.names]); };
  for (const method of ["reload", "replace", "assign"]) Object.defineProperty(window.location, method, { configurable: true, value: record });
  vi.spyOn(window.location, "href", "set").mockImplementation(record);
}

let listenerSpy: MockInstance<EventTarget["addEventListener"]> | null = null;
let observerSpy: MockInstance<MutationObserver["observe"]> | null = null;

/** 记下兜底脚本（和之后挂载的看板）加的事件监听与 MutationObserver，测完拆掉，免得串到下一条。 */
function trackFallbackSideEffects(): void {
  listenerSpy = vi.spyOn(EventTarget.prototype, "addEventListener");
  observerSpy = vi.spyOn(MutationObserver.prototype, "observe");
}

function untrackFallbackSideEffects(): void {
  const calls = listenerSpy?.mock.calls ?? [];
  const targets = listenerSpy?.mock.contexts ?? [];
  calls.forEach(([type, listener, options], i) => {
    const capture = typeof options === "boolean" ? options : options?.capture === true;
    const target: unknown = targets[i];
    if (target instanceof EventTarget) target.removeEventListener(type, listener, capture);
  });
  for (const observer of observerSpy?.mock.contexts ?? []) {
    if (observer instanceof MutationObserver) observer.disconnect();
  }
  listenerSpy = null;
  observerSpy = null;
}

afterEach(() => {
  untrackFallbackSideEffects();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const method of ["reload", "replace", "assign"]) Reflect.deleteProperty(window.location, method);
  navigations.length = 0;
  fakeCaches = null;
  window.localStorage.clear();
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

/**
 * 照真实页面顺序：页面骨架 → 兜底脚本 → DOMContentLoaded →（主 JS 加载失败 / 载入了 / 迟迟不来）→ load，再等 60 秒。
 * 主 bundle 的 CSS 一律不放进来（复现 V7：CSS 和 JS 都 403），兜底不能靠它。happy-dom 拦下主 JS 时会在输出里打一行
 * NotSupportedError，那就是这里模拟的「加载失败」。
 */
async function openBuiltPage(main: MainScript, hooks: PageHooks = {}): Promise<void> {
  const d = requireDist();
  vi.useFakeTimers();
  interceptNavigation();
  document.documentElement.setAttribute("lang", d.lang);
  const css = d.fallbackStyleHrefs.map((href) => readDist(href)).join("\n");
  document.head.innerHTML = `<meta name="viewport" content="${d.viewport}"><style>${css}</style>`;
  document.body.innerHTML = (/<body\b[^>]*>([\s\S]*)<\/body>/iu.exec(d.html)?.[1] ?? "").replace(/<script\b[\s\S]*?<\/script>/giu, "");
  trackFallbackSideEffects();
  for (const src of d.fallbackScriptSrcs) runInThisContext(readDist(src), { filename: src });
  document.dispatchEvent(new Event("DOMContentLoaded", { bubbles: true }));
  await hooks.beforeLoad?.();
  if (hooks.runtimeError === true) window.dispatchEvent(new ErrorEvent("error", { message: "TypeError: boot failed" }));
  if (main !== "absent") {
    setHappyDomScriptOutcome(main === "load-error" ? "error" : "load");
    const script = document.createElement("script");
    script.type = "module";
    script.src = d.mainScriptSrc;
    document.head.appendChild(script);
    setHappyDomScriptOutcome("error");
  }
  window.dispatchEvent(new Event("load"));
  await vi.advanceTimersByTimeAsync(WAIT_MS);
}

function isVisible(el: Element): boolean {
  for (let node: Element | null = el; node !== null; node = node.parentElement) {
    const cs = getComputedStyle(node);
    if (node.hasAttribute("hidden") || node.getAttribute("aria-hidden") === "true" || cs.display === "none" || cs.visibility === "hidden") return false;
  }
  return el.isConnected;
}

function visibleReloadControls(name: RegExp): readonly HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('button, [role="button"], a[href]')]
    .filter((el) => isVisible(el) && name.test(`${el.textContent} ${el.getAttribute("aria-label") ?? ""}`));
}

function visibleTextExcept(skip: Element): string {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (parent !== null && !skip.contains(parent) && isVisible(parent)) parts.push(node.textContent ?? "");
  }
  return parts.join(" ");
}

it.each([
  { label: "主 JS 加载失败（403/404/503 在浏览器上都是 error 事件）", main: "load-error", runtimeError: false, locale: "zh" },
  { label: "主 JS 加载失败（403/404/503 在浏览器上都是 error 事件）", main: "load-error", runtimeError: false, locale: "en" },
  { label: "主 JS 载入后运行出错、没挂上", main: "loaded", runtimeError: true, locale: "zh" },
  { label: "主 JS 迟迟不来（超时未挂载）", main: "absent", runtimeError: false, locale: "en" },
] as const)("标准 3：$label、#orca-board-root 为空时，页面显示看得懂的说明和「重新载入」按钮（$locale）", async ({ main, runtimeError, locale }) => {
  if (locale === "en") window.localStorage.setItem(LOCALE_KEY, "en");
  await openBuiltPage(main, { runtimeError });

  expect(document.getElementById("orca-board-root")?.children.length ?? 0, "#orca-board-root 仍为空").toBe(0);
  const controls = visibleReloadControls(RELOAD_NAME[locale]);
  expect(controls.length, "看得见的重新载入按钮").toBeGreaterThan(0);
  const [button] = controls;
  const text = button === undefined ? "" : visibleTextExcept(button);
  expect(text, "按钮之外的说明文字").toMatch(locale === "zh" ? /\p{Script=Han}{4,}/u : /[A-Za-z]+(?:\s+[A-Za-z]+){2,}/u);
});

it.each([true, false])("标准 3：手指点「重新载入」先清掉 orca-board-shell:* 缓存（有 caches=%s）再刷新，配对凭证 orca-board.owner-token 原样保留", async (withCaches) => {
  window.localStorage.setItem(OWNER_TOKEN_KEY, TOKEN);
  if (withCaches) {
    fakeCaches = new FakeCacheStorage();
    vi.stubGlobal("caches", fakeCaches);
  }
  await openBuiltPage("load-error");
  const [button] = visibleReloadControls(RELOAD_NAME.zh);
  expect(button, "看得见的重新载入按钮").toBeDefined();
  if (button === undefined) return;

  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime.bind(vi) });
  await user.pointer({ keys: "[TouchA]", target: button });
  await vi.advanceTimersByTimeAsync(5_000);

  expect(navigations.length, "触发了刷新（location.reload/replace/assign/href）").toBeGreaterThan(0);
  expect(navigations[0]?.filter((name) => name.startsWith("orca-board-shell:")), "刷新时 orca-board-shell:* 已清空").toEqual([]);
  expect(window.localStorage.getItem(OWNER_TOKEN_KEY)).toBe(TOKEN);
});

const cleanupMounted: Array<{ unmount(): void }> = [];
afterEach(() => { for (const mounted of cleanupMounted.splice(0)) act(() => { mounted.unmount(); }); });

async function mountBoard(): Promise<void> {
  const root = document.getElementById("orca-board-root");
  if (root === null) throw new Error("#orca-board-root missing");
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => null, fetch: () => Promise.resolve(new Response("{}", { status: 404 })),
  });
  await act(async () => {
    const mounted = mountBoardApp(root, {
      apiBundle, credentialStore: createBrowserCredentialStore(window.localStorage), initialLocale: "zh-CN", serviceWorkerContainer: null,
      deviceEnvironment: {
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 27_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.3 Mobile/15E148 Safari/604.1",
        platform: "iPhone", maxTouchPoints: 5, navigatorStandalone: false, displayModeStandalone: false,
      },
    });
    cleanupMounted.push(mounted);
    await vi.advanceTimersByTimeAsync(10);
  });
}

it("标准 3：mountBoardApp 正常挂载后，过了超时也不出现兜底提示", async () => {
  expect(requireDist().fallbackScriptSrcs.length, "页面上确有兜底脚本在跑").toBeGreaterThan(0);
  await openBuiltPage("loaded", { beforeLoad: mountBoard });

  expect(document.getElementById("orca-board-root")?.children.length ?? 0, "看板已挂载").toBeGreaterThan(0);
  expect(visibleReloadControls(/重新载入|reload/iu)).toEqual([]);
});

it("标准 3：主 bundle 来晚了、兜底提示已出现后 mountBoardApp 才挂上时，兜底提示被撤销", async () => {
  await openBuiltPage("absent");
  expect(visibleReloadControls(RELOAD_NAME.zh).length, "先出现了兜底提示").toBeGreaterThan(0);

  await mountBoard();
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });

  expect(document.getElementById("orca-board-root")?.children.length ?? 0, "看板已挂载").toBeGreaterThan(0);
  expect(visibleReloadControls(/重新载入|reload/iu)).toEqual([]);
});

function toPx(value: string, fontPx: number): number | null {
  const m = /^(-?\d*\.?\d+)(px|rem|em)$/u.exec(value.trim());
  if (m === null) return null;
  return Number(m[1]) * (m[2] === "px" ? 1 : m[2] === "rem" ? 16 : fontPx);
}

/** 没有排版引擎，按声明估算按钮高度：min-height/height，或 line-height + 上下 padding + 上下边框。 */
function estimateTouchHeight(el: Element): number {
  const cs = getComputedStyle(el);
  const font = toPx(cs.fontSize, 16) ?? 16;
  const declared = [cs.minHeight, cs.height, cs.getPropertyValue("min-block-size"), cs.getPropertyValue("block-size")].map((v) => toPx(v, font) ?? 0);
  const lineHeight = toPx(cs.lineHeight, font) ?? (/^\d*\.?\d+$/u.test(cs.lineHeight) ? Number(cs.lineHeight) * font : font * 1.2);
  const box = [cs.paddingTop, cs.paddingBottom, cs.borderTopWidth, cs.borderBottomWidth].reduce((sum, v) => sum + (toPx(v, font) ?? 0), 0);
  return Math.max(...declared, lineHeight + box);
}

it("标准 5：兜底提示在 iPhone 上：重新载入按钮触控高度 ≥44px、文字字号 ≥14px、兜底样式用 env(safe-area-inset-*) 让出刘海和底部横条、100dvh 配 100vh 兜底", async () => {
  await openBuiltPage("load-error");
  const [button] = visibleReloadControls(RELOAD_NAME.zh);
  expect(button, "看得见的重新载入按钮").toBeDefined();
  if (button === undefined) return;

  expect(estimateTouchHeight(button), "按钮触控高度（px）").toBeGreaterThanOrEqual(44);
  const textElements = [button, ...[...document.body.querySelectorAll("*")].filter((el) => isVisible(el) && [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? "").trim() !== ""))];
  const small = textElements.map((el) => `${el.tagName} ${getComputedStyle(el).fontSize}`).filter((line) => (toPx(line.split(" ")[1] ?? "", 16) ?? 16) < 14);
  expect(small, "小于 14px 的字").toEqual([]);
  const css = requireDist().fallbackStyleHrefs.map((href) => readDist(href)).join("\n");
  expect(requireDist().viewport).toContain("viewport-fit=cover");
  expect(css).toContain("env(safe-area-inset-");
  expect(css.includes("100dvh") && !css.includes("100vh"), "用了 100dvh 却没配 100vh").toBe(false);
});
