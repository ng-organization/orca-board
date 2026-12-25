import { API_PREFIX } from "@orca-board/contract";
import type { Page, Route } from "playwright-core";
import { expect } from "vitest";
import { z } from "zod";
import { withBoardBrowserContext } from "../board-browser-test-fixture.ts";
import { settleFrames } from "../board-composer-test-fixture.ts";
import { setSafeAreaInsets } from "../board-u15-test-fixture.ts";
import { BARS, measureBar, settleMotion, type MeasuredBar } from "./board-bottom-bar-test-fixture.ts";

export type SimulatedDeviceIdentity = "iphone-standalone" | "ipad-standalone" | "iphone-safari" | "board-mobile-browser";

export interface IosViewportSpec {
  readonly id: string;
  readonly identity: SimulatedDeviceIdentity;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly vhPx: number;
  readonly dvhPx: number;
  readonly safeTopPx: number;
  readonly safeBottomPx: number;
  readonly standalone: boolean;
}

export const OPAQUE_STATUS_BAR_ENV: IosViewportSpec = {
  id: "opaque-home-bar", identity: "iphone-standalone", viewport: { width: 402, height: 812 }, vhPx: 874, dvhPx: 812, safeTopPx: 0, safeBottomPx: 34, standalone: true,
};
const OPAQUE_NO_HOME_BAR_ENV: IosViewportSpec = {
  id: "opaque-no-home-bar", identity: "iphone-standalone", viewport: { width: 402, height: 812 }, vhPx: 874, dvhPx: 812, safeTopPx: 0, safeBottomPx: 0, standalone: true,
};
const TRANSLUCENT_STATUS_BAR_ENV: IosViewportSpec = {
  id: "translucent-status-bar", identity: "iphone-standalone", viewport: { width: 402, height: 874 }, vhPx: 874, dvhPx: 812, safeTopPx: 62, safeBottomPx: 34, standalone: true,
};
const BROWSER_TOOLBAR_EXPANDED_ENV: IosViewportSpec = {
  id: "browser-toolbar-expanded", identity: "board-mobile-browser", viewport: { width: 402, height: 714 }, vhPx: 754, dvhPx: 714, safeTopPx: 0, safeBottomPx: 0, standalone: false,
};
const BROWSER_TOOLBAR_COLLAPSED_ENV: IosViewportSpec = {
  id: "browser-toolbar-collapsed", identity: "board-mobile-browser", viewport: { width: 402, height: 754 }, vhPx: 754, dvhPx: 754, safeTopPx: 0, safeBottomPx: 0, standalone: false,
};
export const IOS_PHONE_ENVIRONMENTS: readonly IosViewportSpec[] = [
  OPAQUE_STATUS_BAR_ENV, OPAQUE_NO_HOME_BAR_ENV, TRANSLUCENT_STATUS_BAR_ENV, BROWSER_TOOLBAR_EXPANDED_ENV, BROWSER_TOOLBAR_COLLAPSED_ENV,
];
export const IPHONE_SAFARI_TOOLBAR_EXPANDED_ENV: IosViewportSpec = {
  id: "iphone-safari-toolbar-expanded", identity: "iphone-safari", viewport: { width: 402, height: 714 }, vhPx: 754, dvhPx: 714, safeTopPx: 0, safeBottomPx: 0, standalone: false,
};
export const IPHONE_SAFARI_TOOLBAR_COLLAPSED_ENV: IosViewportSpec = {
  id: "iphone-safari-toolbar-collapsed", identity: "iphone-safari", viewport: { width: 402, height: 754 }, vhPx: 754, dvhPx: 754, safeTopPx: 0, safeBottomPx: 0, standalone: false,
};
export const IPAD_OPAQUE_STANDALONE_ENV: IosViewportSpec = {
  id: "ipad-opaque-standalone", identity: "ipad-standalone", viewport: { width: 1180, height: 758 }, vhPx: 820, dvhPx: 758, safeTopPx: 0, safeBottomPx: 20, standalone: true,
};

const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1";
const IPAD_DESKTOP_CLASS_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15";

const PROBE_CSS = [
  "#orca-vh-probe{position:fixed;top:0;left:0;width:0;height:100vh;pointer-events:none;visibility:hidden}",
  "#orca-dvh-probe{position:fixed;top:0;left:0;width:0;height:100dvh;pointer-events:none;visibility:hidden}",
  "#orca-standalone-probe{position:fixed;top:0;left:0;width:0;height:0;pointer-events:none;visibility:hidden}",
  "@media (display-mode:standalone){#orca-standalone-probe{height:10px}}",
].join("");

const HEIGHT_UNIT_RE = /(?<![A-Za-z0-9_.%#-])(-?(?:\d+(?:\.\d+)?|\.\d+))(vh|lvh|dvh|svh)(?![A-Za-z0-9_-])/giu;
const STANDALONE_MEDIA_RE = /\(\s*display-mode\s*:\s*(?:standalone|fullscreen)\s*\)/giu;
const STYLE_TAG_RE = /<style\b([^>]*)>([\s\S]*?)<\/style>/giu;

function rewriteIosCss(cssText: string, env: IosViewportSpec): string {
  const withProbes = `${cssText}\n${PROBE_CSS}`;
  const vhDelta = env.vhPx - env.viewport.height;
  const dvhDelta = env.dvhPx - env.viewport.height;
  const unitRewritten = withProbes.replace(HEIGHT_UNIT_RE, (full, numText: string, unit: string) => {
    const lower = unit.toLowerCase();
    const delta = lower === "dvh" || lower === "svh" ? dvhDelta : vhDelta;
    const offset = Math.round(Number.parseFloat(numText) * delta * 100) / 10_000;
    if (offset === 0) return full;
    const op = offset > 0 ? "+" : "-";
    return `calc(${numText}${unit} ${op} ${String(Math.abs(offset))}px)`;
  });
  return env.standalone ? unitRewritten.replace(STANDALONE_MEDIA_RE, "(min-width: 0px)") : unitRewritten;
}

function rewriteIosHtml(htmlText: string, env: IosViewportSpec): string {
  if (!/<style\b/iu.test(htmlText)) return htmlText;
  return htmlText.replace(STYLE_TAG_RE, (full, attrs: string, inner: string) =>
    full.length === 0 ? "" : `<style${attrs}>${rewriteIosCss(inner, env)}</style>`);
}

function defineNavigatorProps(ua: string, platform: string, standalone: boolean): string {
  return [
    `Object.defineProperty(navigator, "userAgent", { get: () => ${JSON.stringify(ua)}, configurable: true });`,
    `Object.defineProperty(navigator, "platform", { get: () => ${JSON.stringify(platform)}, configurable: true });`,
    `Object.defineProperty(navigator, "maxTouchPoints", { get: () => 5, configurable: true });`,
    `Object.defineProperty(navigator, "standalone", { get: () => ${String(standalone)}, configurable: true });`,
  ].join("\n");
}

function defineNavigatorIdentityScript(identity: SimulatedDeviceIdentity): string {
  switch (identity) {
    case "board-mobile-browser": return "";
    case "iphone-standalone": return defineNavigatorProps(IPHONE_UA, "iPhone", true);
    case "iphone-safari": return defineNavigatorProps(IPHONE_UA, "iPhone", false);
    case "ipad-standalone": return defineNavigatorProps(IPAD_DESKTOP_CLASS_UA, "MacIntel", true);
  }
}

function buildIosInitScript(env: IosViewportSpec): string {
  return `(() => {
    ${defineNavigatorIdentityScript(env.identity)}
    if ("serviceWorker" in navigator && navigator.serviceWorker) {
      Object.defineProperty(navigator.serviceWorker, "register", {
        configurable: true, value: () => Promise.reject(new Error("service worker disabled for ios css simulation")),
      });
    }
    const origMatchMedia = window.matchMedia.bind(window);
    window.matchMedia = (query) => /display-mode\\s*:\\s*(?:standalone|fullscreen)/i.test(query)
      ? { matches: ${String(env.standalone)}, media: query, onchange: null, addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false }
      : origMatchMedia(query);
    if (!window.__orcaResizeGateInstalled) {
      window.__orcaResizeGateInstalled = true;
      window.__orcaSuppressResize = false;
      const swallow = (event) => { if (window.__orcaSuppressResize === true) event.stopImmediatePropagation(); };
      window.addEventListener("resize", swallow, true);
      window.visualViewport?.addEventListener("resize", swallow, true);
    }
  })();`;
}

interface PageRouteState { env: IosViewportSpec }
const routedPages = new WeakMap<Page, PageRouteState>();

async function handleStyleOrDocumentRoute(route: Route, state: PageRouteState): Promise<void> {
  const kind = route.request().resourceType();
  const { pathname } = new URL(route.request().url());
  const mayContainStyles = kind === "stylesheet" || kind === "document" || pathname.endsWith(".css") || pathname.endsWith(".html") || pathname === "/";
  if (!mayContainStyles) { await route.continue(); return; }
  const response = await route.fetch();
  const contentType = (response.headers()["content-type"] ?? "").toLowerCase();
  if (contentType.includes("text/css")) { await route.fulfill({ response, body: rewriteIosCss(await response.text(), state.env) }); return; }
  if (contentType.includes("text/html")) { await route.fulfill({ response, body: rewriteIosHtml(await response.text(), state.env) }); return; }
  await route.fulfill({ response });
}

async function ensureIosRoutes(page: Page, env: IosViewportSpec): Promise<void> {
  const existing = routedPages.get(page);
  if (existing !== undefined) { existing.env = env; return; }
  const state: PageRouteState = { env };
  routedPages.set(page, state);
  await page.route((url) => url.pathname.endsWith("/service-worker.js"), (route) =>
    route.fulfill({ status: 404, contentType: "text/plain", body: "disabled" }));
  await page.route((url) => !url.pathname.startsWith(API_PREFIX) && !url.pathname.endsWith("/service-worker.js"),
    (route) => handleStyleOrDocumentRoute(route, state));
}

async function clearServiceWorkersAndCaches(page: Page): Promise<void> {
  await page.evaluate(`(async () => {
    if ("serviceWorker" in navigator && navigator.serviceWorker) {
      await Promise.all((await navigator.serviceWorker.getRegistrations()).map((r) => r.unregister()));
    }
    if ("caches" in window) await Promise.all((await caches.keys()).map((k) => caches.delete(k)));
  })()`);
}

const ProbeSchema = z.object({
  vhHeight: z.number(), dvhHeight: z.number(), standaloneProbeHeight: z.number(),
  standaloneMediaMatches: z.boolean(), innerWidth: z.number(), innerHeight: z.number(), visualHeight: z.number(),
  appleKind: z.enum(["iphone", "ipad", "none"]), navStandalone: z.boolean().nullable(),
});

const EXPECTED_IDENTITY_PROBES: Readonly<Record<SimulatedDeviceIdentity, readonly ["iphone" | "ipad" | "none", boolean | null]>> = {
  "iphone-standalone": ["iphone", true], "ipad-standalone": ["ipad", true], "iphone-safari": ["iphone", false], "board-mobile-browser": ["none", null],
};

export async function assertIosSimulationActive(page: Page, env: IosViewportSpec): Promise<void> {
  const probe = ProbeSchema.parse(await page.evaluate(`(() => {
    const measure = (id) => {
      const el = document.createElement("div"); el.id = id; el.setAttribute("aria-hidden", "true");
      try { document.body.appendChild(el); return el.getBoundingClientRect().height; } finally { el.remove(); }
    };
    const ua = navigator.userAgent, plat = navigator.platform, touch = navigator.maxTouchPoints;
    const isIphone = /\\b(?:iPhone|iPod)\\b/i.test(ua) || /^(?:iPhone|iPod)/i.test(plat);
    const isIpad = /\\biPad\\b/i.test(ua) || /^iPad/i.test(plat) || ((/^Mac/i.test(plat) || /\\bMacintosh\\b/i.test(ua)) && touch > 1);
    return {
      vhHeight: measure("orca-vh-probe"), dvhHeight: measure("orca-dvh-probe"), standaloneProbeHeight: measure("orca-standalone-probe"),
      standaloneMediaMatches: window.matchMedia("(display-mode: standalone)").matches,
      innerWidth: window.innerWidth, innerHeight: window.innerHeight, visualHeight: window.visualViewport ? window.visualViewport.height : window.innerHeight,
      appleKind: isIphone ? "iphone" : isIpad ? "ipad" : "none",
      navStandalone: typeof navigator.standalone === "boolean" ? navigator.standalone : null,
    };
  })()`));
  expect(Math.abs(probe.vhHeight - env.vhPx), `100vh probe (${String(probe.vhHeight)} vs ${String(env.vhPx)})`).toBeLessThanOrEqual(0.5);
  expect(Math.abs(probe.dvhHeight - env.dvhPx), `100dvh probe (${String(probe.dvhHeight)} vs ${String(env.dvhPx)})`).toBeLessThanOrEqual(0.5);
  expect(probe.standaloneProbeHeight, "CSS standalone media rewrite").toBe(env.standalone ? 10 : 0);
  expect(probe.standaloneMediaMatches, "JS matchMedia standalone").toBe(env.standalone);
  expect([probe.appleKind, probe.navStandalone], `device identity (${env.identity})`).toEqual(EXPECTED_IDENTITY_PROBES[env.identity]);
  expect([probe.innerWidth, probe.innerHeight], "viewport size").toEqual([env.viewport.width, env.viewport.height]);
  expect(Math.abs(probe.visualHeight - env.viewport.height), "visualViewport height").toBeLessThanOrEqual(0.5);
}

export async function applyIosEnvironment(page: Page, env: IosViewportSpec): Promise<void> {
  if (env.identity === "iphone-safari") throw new Error("iphone-safari renders the home-screen guide; use withUnpairedIosPage instead");
  await clearServiceWorkersAndCaches(page);
  await ensureIosRoutes(page, env);
  await page.context().addInitScript({ content: buildIosInitScript(env) });
  await page.setViewportSize(env.viewport);
  await page.reload();
  await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"], [data-testid="board-workspace"]')
    .filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
  await setSafeAreaInsets(page, env.safeTopPx, env.safeBottomPx);
  await settleMotion(page);
  await assertIosSimulationActive(page, env);
}

export async function withUnpairedIosPage(baseUrl: string, env: IosViewportSpec, run: (page: Page) => Promise<void>): Promise<void> {
  await withBoardBrowserContext({ viewport: { ...env.viewport }, hasTouch: true, locale: "zh-CN" }, async (context) => {
    await context.addInitScript({ content: buildIosInitScript(env) });
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    await ensureIosRoutes(page, env);
    await page.goto(baseUrl);
    await page.reload();
    await page.getByTestId("auth-required").waitFor({ state: "visible", timeout: 8_000 });
    await setSafeAreaInsets(page, env.safeTopPx, env.safeBottomPx);
    await settleMotion(page);
    await assertIosSimulationActive(page, env);
    await run(page);
  });
}

export interface IosMeasuredBar extends MeasuredBar {
  readonly barTop: number; readonly barBottom: number; readonly buttonGap: number;
}

export async function measureIosBar(page: Page, spot: keyof typeof BARS): Promise<IosMeasuredBar> {
  const bar = await measureBar(page, spot);
  const barBottom = z.number().parse(await page.evaluate(`((selector) => {
    const nav = [...document.querySelectorAll(selector)].find((el) => el.checkVisibility());
    let el = nav, bottom = nav.getBoundingClientRect().bottom;
    while (getComputedStyle(el).position !== "fixed") {
      const parent = el.parentElement;
      if (parent === null || parent === document.body || parent === document.documentElement) break;
      const cs = getComputedStyle(parent);
      const pad = (Number.parseFloat(cs.paddingBottom) || 0) + (Number.parseFloat(cs.borderBottomWidth) || 0);
      const parentBottom = parent.getBoundingClientRect().bottom;
      if (Math.abs(parentBottom - (bottom + pad)) > 1.5) break;
      bottom = parentBottom; el = parent;
    }
    return bottom;
  })(${JSON.stringify(BARS[spot])})`));
  const buttonGap = bar.viewportHeight - Math.max(...bar.buttons.map((b) => b.box.bottom));
  return { ...bar, barTop: bar.box.top, barBottom, buttonGap };
}

const DocLockSchema = z.object({ docScrollHeight: z.number(), bodyScrollHeight: z.number(), innerHeight: z.number(), scrollYAfterPush: z.number() });
export type DocViewportLock = z.infer<typeof DocLockSchema>;

export async function readDocumentViewportLock(page: Page): Promise<DocViewportLock> {
  await settleMotion(page);
  return DocLockSchema.parse(await page.evaluate(`(() => {
    const docScrollHeight = document.documentElement.scrollHeight, bodyScrollHeight = document.body.scrollHeight;
    window.scrollTo(0, 200);
    const scrollYAfterPush = Math.max(window.scrollY, document.scrollingElement ? document.scrollingElement.scrollTop : 0);
    window.scrollTo(0, 0);
    return { docScrollHeight, bodyScrollHeight, innerHeight: window.innerHeight, scrollYAfterPush };
  })()`));
}

export async function simulateForegroundCycle(page: Page, via: "visibilitychange" | "pageshow"): Promise<void> {
  await page.evaluate(`((mode) => {
    const setVis = (state) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
      Object.defineProperty(document, "hidden", { configurable: true, get: () => state === "hidden" });
    };
    if (mode === "pageshow") window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
    setVis("hidden"); document.dispatchEvent(new Event("visibilitychange"));
    setVis("visible"); document.dispatchEvent(new Event("visibilitychange"));
    if (mode === "pageshow") window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  })(${JSON.stringify(via)})`);
  await settleMotion(page);
}

export async function resizeInBackgroundWithoutResizeEvent(page: Page, nextSize: { readonly width: number; readonly height: number }): Promise<void> {
  await page.evaluate(`(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    document.dispatchEvent(new Event("visibilitychange"));
    window.__orcaSuppressResize = true;
  })()`);
  await page.setViewportSize(nextSize);
  await settleFrames(page);
  await page.evaluate(`(() => {
    window.__orcaSuppressResize = false;
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  })()`);
  await settleMotion(page);
}
