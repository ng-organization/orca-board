import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Browser, Locator, Page, Route } from "playwright-core";
import { z } from "zod";
import { expandCollapsedProjects } from "./board-browser-test-fixture.ts";
import {
  fakeHcSource,
  freshLoginUrl,
  startBoardServer,
  withServerAndBrowser,
} from "./board-composer-slash-picker-test-fixture.ts";
import { conversationHeaderMenuTrigger } from "./board-conversation-u5-test-fixture.ts";
import { settleRendering } from "./board-offline-notice-test-fixture.ts";
import { startOfflineProxy, type OfflineProxy } from "./board-offline-proxy-test-fixture.ts";
import type { RunningServer } from "./index.ts";

export type U16Locale = "zh-CN" | "en";

export interface U16Viewport {
  readonly width: number;
  readonly height: number;
}

export const U16_MOBILE: U16Viewport = { width: 390, height: 844 };
export const U16_DESKTOP: U16Viewport = { width: 1280, height: 800 };
export const U16_WORKING_AGENT_ID = "m1:t1";
export const U16_IDLE_AGENT_ID = "m1:t2";
export const U16_OWNER_LINE = "U16_OWNER_MESSAGE_LINE";
export const U16_AI_LINE = "U16_AI_REPLY_LINE";
export const U16_PIN_PATH_RE = /^\/api\/terminals\/[^/]+\/pin$/u;

const SESSION_ID = "sess-u16-653";
const BORN_MS = Date.parse("2026-12-16T08:00:00.000Z");

export interface U16BoardEnv {
  readonly proxy: OfflineProxy;
  readonly openBoard: (options: {
    readonly viewport: U16Viewport;
    readonly locale: U16Locale;
    readonly useClock?: boolean;
    /** Opens a touch-screen phone window (hasTouch + isMobile), for tests that tap like a finger. */
    readonly touch?: boolean;
  }) => Promise<Page>;
}

function buildTerminals(workDir: string): readonly Record<string, unknown>[] {
  const specs = [
    { address: "t1", name: "alpha-working", state: "working" },
    { address: "t2", name: "beta-idle", state: "idle" },
  ] as const;
  return specs.map((spec, idx) => ({
    address: spec.address, name: spec.name, labels: {}, parent: null, title: "", state: "live",
    argv: ["claude"], cwd: workDir, pid: process.pid, created_ms: BORN_MS + idx * 60_000,
    status_ms: BORN_MS + idx * 60_000 + 5_000, turn: 1, reported: true,
    status: { state: spec.state, app: "claude-code" },
    foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: workDir },
  }));
}

async function openBoardPage(
  browser: Browser,
  server: RunningServer,
  proxy: OfflineProxy,
  options: { readonly viewport: U16Viewport; readonly locale: U16Locale; readonly useClock?: boolean; readonly touch?: boolean },
): Promise<Page> {
  const touch = options.touch === true ? { hasTouch: true, isMobile: true } : {};
  const context = await browser.newContext({ viewport: { ...options.viewport }, locale: options.locale, ...touch });
  const page = await context.newPage();
  page.setDefaultTimeout(6_000);
  if (options.useClock === true) await page.clock.install();
  const login = new URL(await freshLoginUrl(server));
  await page.goto(`${proxy.baseUrl}/${login.hash}`);
  await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]')
    .filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
  await expandCollapsedProjects(page);
  await page.mouse.move(options.viewport.width - 1, options.viewport.height - 1);
  return page;
}

export async function withU16Board(run: (env: U16BoardEnv) => Promise<void>): Promise<void> {
  const boot = async (rootDir: string): Promise<RunningServer> => {
    const workDir = join(rootDir, "work");
    mkdirSync(workDir, { recursive: true });
    const hcBin = join(rootDir, "fake-hc-u16-653");
    writeFileSync(hcBin, fakeHcSource(buildTerminals(workDir)), { encoding: "utf8", mode: 0o755 });
    const convFile = join(rootDir, `${SESSION_ID}.jsonl`);
    writeFileSync(convFile, [
      { type: "user", timestamp: "2026-12-16T08:10:01.000Z", message: { content: U16_OWNER_LINE } },
      { type: "assistant", timestamp: "2026-12-16T08:10:02.000Z", message: { content: [{ type: "text", text: U16_AI_LINE }] } },
    ].map((line) => `${JSON.stringify(line)}\n`).join(""), "utf8");
    return startBoardServer(rootDir, { hcBin, convFile, sessionId: SESSION_ID, hcSession: "isolated-board-u16-653" });
  };
  await withServerAndBrowser("orca-board-u16-653-", boot, async (server, browser) => {
    const proxy = await startOfflineProxy(server.baseUrl);
    try {
      await run({ proxy, openBoard: (options) => openBoardPage(browser, server, proxy, options) });
    } finally {
      await proxy.close();
    }
  });
}

export async function openU16Conversation(page: Page, agentId: string): Promise<void> {
  const list = page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first();
  if ((await list.count()) === 0) {
    await page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).first().click();
    const drawer = page.locator('[role="dialog"]').filter({ visible: true }).first();
    await drawer.waitFor({ state: "visible", timeout: 5_000 });
    await expandCollapsedProjects(drawer);
    await drawer.getByTestId(`agent-open-${agentId}`).first().click();
    await drawer.waitFor({ state: "hidden", timeout: 4_000 });
  } else {
    await expandCollapsedProjects(list);
    await list.getByTestId(`agent-open-${agentId}`).first().click();
  }
  await page.getByTestId("conversation-view").getByText(U16_AI_LINE).waitFor({ state: "visible", timeout: 8_000 });
  await page.getByTestId("composer-textarea").waitFor({ state: "visible", timeout: 5_000 });
}

export async function openPinMenuItem(page: Page, pattern: RegExp): Promise<Locator> {
  const trigger = conversationHeaderMenuTrigger(page);
  await trigger.waitFor({ state: "visible", timeout: 5_000 });
  await trigger.click();
  const menu = page.locator('[role="menu"]').filter({ visible: true }).first();
  await menu.waitFor({ state: "visible", timeout: 5_000 });
  const item = menu.locator('[role="menuitem"]').filter({ hasText: pattern }).first();
  await item.waitFor({ state: "visible", timeout: 5_000 });
  return item;
}

export async function injectSafeAreaInsets(page: Page, topPx: number, bottomPx: number): Promise<void> {
  await page.evaluate(`(() => {
    const s = document.documentElement.style;
    s.setProperty("--space-safe-top", "${String(topPx)}px");
    s.setProperty("--space-safe-bottom", "${String(bottomPx)}px");
  })()`);
  await settleRendering(page);
}

export async function routePinError(
  page: Page,
  status: 500 | 429 | 426,
  code: "INTERNAL_ERROR" | "RATE_LIMITED" | "CONTRACT_VERSION_MISMATCH",
): Promise<void> {
  const params = code === "RATE_LIMITED" ? { retryAfterMs: 15_000 } : {};
  const body = JSON.stringify({ defined: true, code, status, message: code, data: { params } });
  await page.route(
    (url) => U16_PIN_PATH_RE.test(decodeURIComponent(url.pathname)),
    (route: Route) => route.request().method() === "POST"
      ? route.fulfill({ status, contentType: "application/json", body })
      : route.continue(),
  );
}

const BoxSchema = z.object({
  left: z.number(), top: z.number(), right: z.number(), bottom: z.number(), width: z.number(), height: z.number(),
});
const RgbaSchema = z.object({ r: z.number(), g: z.number(), b: z.number(), a: z.number() });
const BannerButtonSchema = z.object({ text: z.string(), box: BoxSchema });
const StageBannerSchema = z.object({
  text: z.string(), box: BoxSchema, fg: RgbaSchema, textFg: RgbaSchema, bg: RgbaSchema,
  buttons: z.array(BannerButtonSchema),
});
const ConversationLayoutSchema = z.object({
  headerBox: BoxSchema, scrollBox: BoxSchema,
  ownerVisible: z.boolean(), aiVisible: z.boolean(),
  ownerBox: BoxSchema.nullable(), aiBox: BoxSchema.nullable(),
  textareaDisabled: z.boolean(), plusDisabled: z.boolean(),
  rightActionCount: z.number(), rightActionDisabled: z.boolean(),
  lockBannerCount: z.number(), composerText: z.string(),
  innerHeight: z.number(), scrollHeight: z.number(), scrollWidth: z.number(),
  clientWidth: z.number(), scrollY: z.number(), lastBottom: z.number(),
});

export type U16Box = z.infer<typeof BoxSchema>;
export type U16Rgba = z.infer<typeof RgbaSchema>;
export type U16StageBanner = z.infer<typeof StageBannerSchema>;
export type U16ConversationLayout = z.infer<typeof ConversationLayoutSchema>;

export function isCoralRed(c: U16Rgba): boolean {
  return c.a > 0 && c.r > c.g + 15 && c.r > c.b + 15 && (c.r - c.g) > (c.g - c.b);
}

export function isAmberTone(c: U16Rgba): boolean {
  return c.a > 0 && c.r > c.b + 20 && c.g > c.b + 15 && (c.g - c.b) >= (c.r - c.g);
}

export function boxesOverlap(a: U16Box, b: U16Box): boolean {
  const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return w > 0.5 && h > 0.5;
}

export async function readStageRoleBanners(page: Page, role: "status" | "alert"): Promise<readonly U16StageBanner[]> {
  await settleRendering(page);
  const raw: unknown = await page.evaluate(`((roleName) => {
    const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && el.checkVisibility({ opacityProperty: true, visibilityProperty: true }); };
    const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
    const norm = (s) => (s ?? "").replace(/\\s+/g, " ").trim();
    const toRgba = (css) => {
      const c = document.createElement("canvas"); c.width = 1; c.height = 1;
      const ctx = c.getContext("2d"); if (ctx === null) return { r: 0, g: 0, b: 0, a: 0 };
      ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = css; ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return { r: d[0], g: d[1], b: d[2], a: d[3] };
    };
    const found = [...document.querySelectorAll('[role="' + roleName + '"]')].filter((el) =>
      shown(el) && el.closest('[data-testid="conversation-scroll"], [data-testid="message-composer"], aside, [role="dialog"]') === null
    );
    const leaves = found.filter((el) => !found.some((o) => o !== el && el.contains(o)));
    return leaves.map((el) => {
      const cs = getComputedStyle(el);
      const textNode = [...el.querySelectorAll("span, p, div")].find((n) => shown(n) && n.closest("button") === null && norm(n.textContent).length > 0) ?? el;
      const buttons = [...el.querySelectorAll("button")].filter(shown).map((b) => ({ text: norm(b.innerText || b.textContent), box: box(b) }));
      return {
        text: norm(el.innerText || el.textContent), box: box(el),
        fg: toRgba(cs.color), textFg: toRgba(getComputedStyle(textNode).color), bg: toRgba(cs.backgroundColor), buttons,
      };
    });
  })(${JSON.stringify(role)})`);
  return z.array(StageBannerSchema).parse(raw);
}

export async function readConversationLayout(page: Page): Promise<U16ConversationLayout> {
  await settleRendering(page);
  const raw: unknown = await page.evaluate(`((ownerMark, aiMark) => {
    const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; };
    const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
    const conv = document.querySelector('[data-testid="conversation-view"]');
    const header = conv?.querySelector("header") ?? [...document.querySelectorAll("header")].find((h) => shown(h) && h.closest('aside, [role="dialog"]') === null) ?? null;
    const scroll = document.querySelector('[data-testid="conversation-scroll"]');
    const composer = document.querySelector('[data-testid="message-composer"]');
    const ta = document.querySelector('[data-testid="composer-textarea"]');
    const plus = composer.querySelectorAll(".composer-capsule button")[1] ?? null;
    const rightBtns = [...document.querySelectorAll('[data-testid="composer-send-button"], [data-testid="stop-agent-button"]')].filter(shown);
    if (header === null || scroll === null || composer === null || ta === null || plus === null) throw new Error("missing conversation layout nodes");
    const findLine = (mark) => [...scroll.querySelectorAll("*")].find((el) => el.childElementCount === 0 && shown(el) && (el.textContent ?? "").includes(mark)) ?? null;
    const [ownerEl, aiEl] = [findLine(ownerMark), findLine(aiMark)];
    const cap = ta.closest(".composer-capsule");
    const bottoms = [ta.getBoundingClientRect().bottom, plus.getBoundingClientRect().bottom, ...rightBtns.map((b) => b.getBoundingClientRect().bottom)];
    if (cap !== null) bottoms.push(cap.getBoundingClientRect().bottom);
    const d = document.documentElement;
    return {
      headerBox: box(header), scrollBox: box(scroll),
      ownerVisible: ownerEl !== null, aiVisible: aiEl !== null,
      ownerBox: ownerEl !== null ? box(ownerEl) : null, aiBox: aiEl !== null ? box(aiEl) : null,
      textareaDisabled: Boolean(ta.disabled) || ta.getAttribute("aria-disabled") === "true",
      plusDisabled: Boolean(plus.disabled) || plus.getAttribute("aria-disabled") === "true",
      rightActionCount: rightBtns.length,
      rightActionDisabled: rightBtns.length > 0 && rightBtns.every((b) => Boolean(b.disabled) || b.getAttribute("aria-disabled") === "true"),
      lockBannerCount: document.querySelectorAll('[data-testid="composer-lock-banner"]').length,
      composerText: (composer.innerText ?? "").replace(/\\s+/g, " ").trim(),
      innerHeight: window.innerHeight, scrollHeight: d.scrollHeight, scrollWidth: d.scrollWidth,
      clientWidth: d.clientWidth, scrollY: window.scrollY, lastBottom: Math.max(...bottoms),
    };
  })(${JSON.stringify(U16_OWNER_LINE)}, ${JSON.stringify(U16_AI_LINE)})`);
  return ConversationLayoutSchema.parse(raw);
}
