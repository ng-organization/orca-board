import { API_PREFIX } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import type { Locator, Page, Route } from "playwright-core";
import { expect } from "vitest";
import { z } from "zod";
import { expandCollapsedProjects } from "./board-browser-test-fixture.ts";
import type { OfflineProxy } from "./board-offline-proxy-test-fixture.ts";
import { dispatchVisibility } from "./board-quota-measure-test-fixture.ts";
import {
  U16_AI_LINE,
  U16_DESKTOP,
  U16_MOBILE,
  U16_WORKING_AGENT_ID,
  withU16Board,
  type U16Viewport,
} from "./board-u16-test-fixture.ts";

// #970 夹具：断线时页面被切走（visibilitychange → hidden）再切回来。
// - 后台是真的，herdr-core 是假的（board-u16-test-fixture.ts 那一套：两个 Claude AI，先打开 m1:t1 的对话）；
//   浏览器经 board-offline-proxy-test-fixture.ts 的代理连后台。
// - 页面时钟不装、不停：看板自己的重试、计时全按真实时间走（停住时钟就碰不到 #970）。
// - 打开对话以后把页面的 CPU 调慢到手机水平（Chrome 开发者工具的 CPU 降速，CPU_SLOWDOWN 倍）：
//   #970 的死循环每转一圈只要跨过 1 毫秒就会接着转，真手机比跑测试的电脑慢好几倍，所以手机上几乎回回崩；
//   不降速时，快电脑上偶尔一圈落在同一毫秒里、躲过去。时钟照旧是真的，只是页面算得慢。
// - 「断网」= 代理掐掉已连着的事件流，浏览器里再拒掉之后每一次发往后台的请求（接口和 /health，像手机 Tailscale 断了），
//   看板自己的事件流重试会一次次失败、间隔一次比一次长；「恢复」= 不再拒。
// - 切走 / 切回 = 改 document.visibilityState 并发 visibilitychange（board-quota-measure-test-fixture.ts 的 dispatchVisibility）。
// - 手机窗口 390×844、hasTouch，点按用 `.tap()`；桌面窗口 1280×800 用鼠标。

const EVENTS_PATH = `${API_PREFIX}/events`;
const HEALTH_PATH = "/health";
const LIST_SELECTOR = '[data-testid="project-list"], [data-testid="sidebar-project-list"]';
const LOCALES: readonly Locale[] = ["zh-CN", "en"];
const ERROR_PAGE_HEADINGS: readonly string[] = LOCALES.map((locale) => t(locale, "shell_recovery.boot_heading"));
const CPU_SLOWDOWN = 4;
const RED_BAR_TEST_IDS = ["error-banner", "conversation-error", "questions-error-banner", "composer-error"] as const;

interface HiddenBoardDevice {
  readonly name: "phone" | "desktop";
  readonly touch: boolean;
  readonly viewport: U16Viewport;
}

const PHONE: HiddenBoardDevice = { name: "phone", touch: true, viewport: U16_MOBILE };
const DESKTOP: HiddenBoardDevice = { name: "desktop", touch: false, viewport: U16_DESKTOP };

export interface HiddenBoardCase {
  readonly device: HiddenBoardDevice;
  readonly locale: Locale;
  readonly tag: string;
}

/** Phone (touch) and desktop, each in Chinese and English. */
export const HIDDEN_BOARD_CASES: readonly HiddenBoardCase[] = [PHONE, DESKTOP].flatMap((device) => LOCALES.map((locale) => ({
  device, locale, tag: `${device.name} ${String(device.viewport.width)}×${String(device.viewport.height)} ${locale}`,
})));

export interface HiddenBoard {
  readonly page: Page;
  readonly tag: string;
  /** Uncaught page errors and console errors seen so far, except the browser's own "Failed to load resource" lines for refused requests. */
  readonly pageErrors: () => readonly string[];
  /** Event-stream requests the page has sent so far. */
  readonly eventsSent: () => number;
  /** Event-stream requests refused since the network was cut (each one is a failed retry of the board). */
  readonly refusedRetries: () => number;
  /** The network to the backend goes away: the open event stream drops, every later backend request (API, /health) is refused. */
  readonly cutNetwork: () => Promise<void>;
  /** The network to the backend is back: requests are no longer refused. */
  readonly restoreNetwork: () => Promise<void>;
}

function isEventPath(url: URL): boolean {
  return decodeURIComponent(url.pathname) === EVENTS_PATH;
}

function isBackendPath(url: URL): boolean {
  return url.pathname.startsWith(`${API_PREFIX}/`) || url.pathname === HEALTH_PATH;
}

function watchBoard(page: Page, proxy: OfflineProxy, tag: string): HiddenBoard {
  const errors: string[] = [];
  const counts = { sent: 0, refused: 0 };
  const brief = (text: string): string => text.replace(/\s+/gu, " ").slice(0, 240);
  page.on("pageerror", (err) => { errors.push(`pageerror: ${brief(err.message)}`); });
  page.on("console", (msg) => {
    if (msg.type() === "error" && !msg.text().startsWith("Failed to load resource")) errors.push(`console.error: ${brief(msg.text())}`);
  });
  page.on("request", (req) => { if (isEventPath(new URL(req.url()))) counts.sent += 1; });
  const refuse = async (route: Route): Promise<void> => {
    if (isEventPath(new URL(route.request().url()))) counts.refused += 1;
    await route.abort("connectionrefused");
  };
  return {
    page, tag,
    pageErrors: () => [...errors],
    eventsSent: () => counts.sent,
    refusedRetries: () => counts.refused,
    cutNetwork: async () => {
      await page.route(isBackendPath, refuse);
      proxy.dropEvents();
    },
    restoreNetwork: () => page.unroute(isBackendPath, refuse),
  };
}

async function press(touch: boolean, target: Locator): Promise<void> {
  if (touch) await target.tap();
  else await target.click();
}

async function openConversation(page: Page, device: HiddenBoardDevice): Promise<void> {
  const list = page.locator(LIST_SELECTOR).filter({ visible: true }).first();
  await expandCollapsedProjects(list);
  await press(device.touch, list.getByTestId(`agent-open-${U16_WORKING_AGENT_ID}`).first());
  await page.getByTestId("conversation-view").getByText(U16_AI_LINE).waitFor({ state: "visible", timeout: 8_000 });
  await page.getByTestId("composer-textarea").waitFor({ state: "visible", timeout: 5_000 });
}

/**
 * Boots the fake core and the real backend, opens one window for `c` (page clock left alone) with m1:t1's conversation open,
 * slows the page's CPU down to a phone's, hands it over.
 */
export async function withHiddenBoard(c: HiddenBoardCase, run: (board: HiddenBoard) => Promise<void>): Promise<void> {
  await withU16Board(async ({ proxy, openBoard }) => {
    const page = await openBoard({ viewport: c.device.viewport, locale: c.locale, touch: c.device.touch });
    const board = watchBoard(page, proxy, c.tag);
    await openConversation(page, c.device);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU_SLOWDOWN });
    await run(board);
    await page.context().close();
  });
}

export async function hidePage(board: HiddenBoard): Promise<void> {
  await dispatchVisibility(board.page, "hidden");
}

const CrashStateSchema = z.object({ errorPage: z.boolean(), renderError: z.string().nullable() });

async function readCrashState(page: Page): Promise<z.infer<typeof CrashStateSchema>> {
  return CrashStateSchema.parse(await page.evaluate(`(() => {
    const headings = ${JSON.stringify(ERROR_PAGE_HEADINGS)};
    const errorPage = [...document.querySelectorAll("h1, h2, [role=alert]")].some((el) => headings.some((h) => (el.textContent ?? "").includes(h)));
    const last = globalThis.__ORCA_LAST_RENDER_ERROR__;
    return { errorPage, renderError: last === undefined ? null : String(last.message ?? last) };
  })()`));
}

/** The board has not crashed: no "board failed to load" page, no render error caught by the board, no uncaught error or console error. */
export async function expectNoCrash(board: HiddenBoard, stage: string): Promise<void> {
  const state = await readCrashState(board.page);
  const detail = JSON.stringify({ ...state, pageErrors: board.pageErrors() });
  const errorPageNames = ERROR_PAGE_HEADINGS.map((heading) => `"${heading}"`).join(" / ");
  expect(state.renderError, `${board.tag} ${stage}: the board must not crash while rendering (e.g. "Maximum update depth exceeded") ${detail}`).toBeNull();
  expect(state.errorPage, `${board.tag} ${stage}: the ${errorPageNames} error page must not show ${detail}`).toBe(false);
  expect(board.pageErrors(), `${board.tag} ${stage}: no pageerror / console.error`).toEqual([]);
}

/** Lets real time pass until the board's own retries have been refused `failures` times in all; fails at once if the board crashes meanwhile. */
export async function waitForRefusedRetries(board: HiddenBoard, failures: number, stage: string): Promise<void> {
  const deadline = Date.now() + 8_000;
  for (;;) {
    await expectNoCrash(board, stage);
    if (board.refusedRetries() >= failures) return;
    if (Date.now() > deadline) {
      throw new Error(`${board.tag} ${stage}: the board's event-stream retries were refused ${String(board.refusedRetries())} time(s) in 8 s, expected ${String(failures)}`);
    }
    await new Promise<void>((done) => setTimeout(done, 20));
  }
}

const ReturnLogSchema = z.object({ bothMs: z.array(z.number()), lastMs: z.number() });
type ReturnLog = z.infer<typeof ReturnLogSchema>;

/**
 * Starts an in-page recorder (real time, every 20 ms and on every DOM change) of moments when a yellow offline notice and a red
 * error bar are both on screen, then brings the page back (visibilitychange → visible). Times are ms after the return.
 */
export async function showPageAndRecord(board: HiddenBoard): Promise<void> {
  await startReturnRecorder(board.page);
  await dispatchVisibility(board.page, "visible");
}

async function startReturnRecorder(page: Page): Promise<void> {
  await page.evaluate(`(() => {
    const redIds = ${JSON.stringify(RED_BAR_TEST_IDS)};
    const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && el.checkVisibility({ opacityProperty: true, visibilityProperty: true }); };
    const anyShown = (ids) => ids.some((id) => [...document.querySelectorAll('[data-testid="' + id + '"]')].some(shown));
    const log = { since: performance.now(), bothMs: [], lastMs: 0 };
    window.__orca970ReturnLog = log;
    const scan = () => {
      const ms = Math.round(performance.now() - log.since);
      log.lastMs = ms;
      if (anyShown(["offline-notice"]) && anyShown(redIds)) log.bothMs.push(ms);
    };
    setInterval(scan, 20);
    new MutationObserver(scan).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
  })()`);
}

async function readReturnLog(page: Page): Promise<ReturnLog> {
  return ReturnLogSchema.parse(await page.evaluate("({ bothMs: window.__orca970ReturnLog.bothMs, lastMs: window.__orca970ReturnLog.lastMs })"));
}

/**
 * Waits (real time) until the recorder has watched at least `ms` after the return, then gives the times (ms after the return)
 * when a yellow offline notice and a red error bar were both on screen.
 */
export async function watchAfterReturn(board: HiddenBoard, ms: number): Promise<readonly number[]> {
  await expect.poll(async () => (await readReturnLog(board.page)).lastMs, {
    message: `${board.tag}: the recorder should have watched ${String(ms)} ms after the return`, timeout: ms + 3_000, interval: 100,
  }).toBeGreaterThanOrEqual(ms);
  return (await readReturnLog(board.page)).bothMs;
}

/** Polls (every 20 ms, for `withinMs`) whether the board has sent a new event-stream request since `sentBefore`. */
export async function sentNewEventStream(board: HiddenBoard, sentBefore: number, withinMs: number): Promise<boolean> {
  const deadline = Date.now() + withinMs;
  while (Date.now() <= deadline) {
    if (board.eventsSent() > sentBefore) return true;
    await new Promise<void>((done) => setTimeout(done, 20));
  }
  return board.eventsSent() > sentBefore;
}
