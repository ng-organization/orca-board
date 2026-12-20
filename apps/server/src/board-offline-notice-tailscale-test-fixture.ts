import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { API_PREFIX } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import type { Browser, Locator, Page } from "playwright-core";
import { expect } from "vitest";
import { z } from "zod";
import { expandCollapsedProjects } from "./board-browser-test-fixture.ts";
import { fakeHcSource, freshLoginUrl, startBoardServer, withServerAndBrowser } from "./board-composer-slash-picker-test-fixture.ts";
import { conversationHeaderMenuTrigger } from "./board-conversation-u5-test-fixture.ts";
import { settleRendering } from "./board-offline-notice-test-fixture.ts";
import { startOfflineProxy, type OfflineProxy } from "./board-offline-proxy-test-fixture.ts";
import type { RunningServer } from "./index.ts";

// #968 夹具：断线时看板上的 Tailscale 提示。
// - 后台是真的（startServer），herdr-core 是假的：一台机器 m1、两个 Claude AI——m1:t1「空着」（测试先打开它的对话），
//   m1:t2「干完没看」（new_reply，「切对话」点它时看板会顺手标已查看）。对话内容（主人一句、AI 一句）由测试文件给，用真实的中文长句。
// - 每开一扇窗口都新起一个 board-offline-proxy-test-fixture.ts 的代理，浏览器只经它连后台：
//   `loseHost` 把代理整个关掉（手机上 Tailscale 断了：已连着的流全断、再连被拒，浏览器自己仍算在线）；
//   `loseNetwork` 再加上浏览器判离线（手机没网）。
// - 手机窗口 390×844、hasTouch，点按用 `.tap()`；桌面窗口 1280×800 用鼠标。

export const OPEN_AGENT_ID = "m1:t1";
export const REPLY_AGENT_ID = "m1:t2";
export const BOARD_EVENTS_PATH = `${API_PREFIX}/events`;
export const HEALTH_PATH = "/health";

export interface BoardDevice {
  readonly name: "phone" | "desktop";
  readonly touch: boolean;
  readonly viewport: { readonly width: number; readonly height: number };
}
export const PHONE: BoardDevice = { name: "phone", touch: true, viewport: { width: 390, height: 844 } };
export const DESKTOP: BoardDevice = { name: "desktop", touch: false, viewport: { width: 1280, height: 800 } };
export const LOCALES: readonly Locale[] = ["zh-CN", "en"];

interface NetworkLog {
  /** Requests the page sent to `path` (decoded pathname). */
  readonly sent: (path: string) => number;
  /** Requests to `path` that failed at the network level. */
  readonly failed: (path: string) => number;
}

export interface ConversationLines {
  readonly owner: string;
  readonly ai: string;
}

interface EventFetchCounts {
  readonly started: number;
  readonly inFlight: number;
}

export interface TailscaleBoard {
  readonly page: Page;
  readonly lines: ConversationLines;
  readonly proxy: OfflineProxy;
  readonly device: BoardDevice;
  readonly locale: Locale;
  readonly net: NetworkLog;
  readonly eventFetches: () => Promise<EventFetchCounts>;
  readonly tag: string;
}

export type OpenTailscaleBoard = (device: BoardDevice, locale: Locale, options?: { readonly clock?: boolean }) => Promise<TailscaleBoard>;

const SESSION_ID = "sess-offline-tailscale-968";
const BORN_MS = Date.parse("2026-12-19T08:00:00.000Z");
const LIST_SELECTOR = '[data-testid="project-list"], [data-testid="sidebar-project-list"]';

export function conversationEventsPath(agentId: string): string {
  return `${API_PREFIX}/agents/${agentId}/conversation/events`;
}

export function markReadPath(agentId: string): string {
  return `${API_PREFIX}/agents/${agentId}/read`;
}

export function pinPath(terminalId: string): string {
  return `${API_PREFIX}/terminals/${terminalId}/pin`;
}

function buildTerminals(workDir: string): readonly Record<string, unknown>[] {
  const specs = [
    { address: "t1", name: "notes-writer", state: "idle" },
    { address: "t2", name: "copy-reviewer", state: "done" },
  ] as const;
  return specs.map((spec, idx) => ({
    address: spec.address, name: spec.name, labels: {}, parent: null, title: "", state: "live",
    argv: ["claude"], cwd: workDir, pid: process.pid, created_ms: BORN_MS + idx * 90_000,
    status_ms: BORN_MS + idx * 90_000 + 7_000, turn: 2, reported: true,
    status: { state: spec.state, app: "claude-code" },
    foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: workDir },
  }));
}

async function bootBoardServer(rootDir: string, lines: ConversationLines): Promise<RunningServer> {
  const workDir = join(rootDir, "work");
  mkdirSync(workDir, { recursive: true });
  const hcBin = join(rootDir, "fake-hc-tailscale-968");
  writeFileSync(hcBin, fakeHcSource(buildTerminals(workDir)), { encoding: "utf8", mode: 0o755 });
  const convFile = join(rootDir, `${SESSION_ID}.jsonl`);
  writeFileSync(convFile, [
    { type: "user", timestamp: "2026-12-19T08:20:01.000Z", message: { content: lines.owner } },
    { type: "assistant", timestamp: "2026-12-19T08:20:09.000Z", message: { content: [{ type: "text", text: lines.ai }] } },
  ].map((line) => `${JSON.stringify(line)}\n`).join(""), "utf8");
  return startBoardServer(rootDir, { hcBin, convFile, sessionId: SESSION_ID, hcSession: "isolated-board-tailscale-968" });
}

function watchNetwork(page: Page): NetworkLog {
  const sent: string[] = [];
  const failed: string[] = [];
  const pathOf = (url: string): string => decodeURIComponent(new URL(url).pathname);
  page.on("request", (req) => { sent.push(pathOf(req.url())); });
  page.on("requestfailed", (req) => { failed.push(pathOf(req.url())); });
  const count = (list: readonly string[], path: string): number => list.filter((p) => p === path).length;
  return { sent: (path) => count(sent, path), failed: (path) => count(failed, path) };
}

interface WindowSpec {
  readonly device: BoardDevice;
  readonly locale: Locale;
  readonly clock: boolean;
  readonly lines: ConversationLines;
}

const EventFetchCountsSchema = z.object({ started: z.number(), inFlight: z.number() });

const EVENT_FETCH_OBSERVER_JS = `(() => {
  const counts = { started: 0, inFlight: 0 };
  const origFetch = globalThis.fetch.bind(globalThis);
  globalThis.__orcaEventFetchCounts = counts;
  globalThis.fetch = (input, init) => {
    const raw = typeof input === "string" ? input : (input instanceof URL ? input.href : input.url);
    if (decodeURIComponent(new URL(raw, location.href).pathname) === ${JSON.stringify(BOARD_EVENTS_PATH)}) {
      counts.started += 1;
      counts.inFlight += 1;
      const done = () => { counts.inFlight -= 1; };
      return origFetch(input, init).then((res) => { done(); return res; }, (err) => { done(); throw err; });
    }
    return origFetch(input, init);
  };
})()`;

async function readEventFetches(page: Page): Promise<EventFetchCounts> {
  return EventFetchCountsSchema.parse(await page.evaluate("globalThis.__orcaEventFetchCounts"));
}

async function openWindow(browser: Browser, server: RunningServer, spec: WindowSpec): Promise<TailscaleBoard> {
  const { device, locale } = spec;
  const proxy = await startOfflineProxy(server.baseUrl);
  const context = await browser.newContext(device.touch
    ? { viewport: { ...device.viewport }, hasTouch: true, isMobile: true, locale }
    : { viewport: { ...device.viewport }, locale });
  const page = await context.newPage();
  page.setDefaultTimeout(6_000);
  const net = watchNetwork(page);
  if (spec.clock) await page.clock.install();
  await page.addInitScript(EVENT_FETCH_OBSERVER_JS);
  const login = new URL(await freshLoginUrl(server));
  await page.goto(`${proxy.baseUrl}/${login.hash}`);
  await page.locator(LIST_SELECTOR).filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
  await expandCollapsedProjects(page);
  return {
    page, lines: spec.lines, proxy, device, locale, net,
    eventFetches: () => readEventFetches(page),
    tag: `${device.name} ${String(device.viewport.width)}×${String(device.viewport.height)} ${locale}`,
  };
}

/** Boots the fake core and the real backend once with `lines` as the conversation; every `open` gets its own window and its own proxy. */
export async function withTailscaleBoard(lines: ConversationLines, run: (open: OpenTailscaleBoard) => Promise<void>): Promise<void> {
  const proxies: OfflineProxy[] = [];
  await withServerAndBrowser("orca-board-tailscale-968-", (rootDir) => bootBoardServer(rootDir, lines), async (server, browser) => {
    try {
      await run(async (device, locale, options) => {
        const board = await openWindow(browser, server, { device, locale, clock: options?.clock === true, lines });
        proxies.push(board.proxy);
        return board;
      });
    } finally {
      for (const proxy of proxies) await proxy.close();
    }
  });
}

/** A finger tap on the phone, a mouse click on the desktop. */
async function press(board: TailscaleBoard, target: Locator): Promise<void> {
  if (board.device.touch) await target.tap();
  else await target.click();
}

/** Opens `agentId`'s conversation from the list (the phone goes through the drawer) and waits for its messages. */
export async function openConversation(board: TailscaleBoard, agentId: string): Promise<void> {
  const { page } = board;
  const list = page.locator(LIST_SELECTOR).filter({ visible: true }).first();
  if ((await list.count()) === 0) {
    await press(board, page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).first());
    const drawer = page.locator('[role="dialog"]').filter({ visible: true }).first();
    await drawer.waitFor({ state: "visible", timeout: 5_000 });
    await expandCollapsedProjects(drawer);
    await press(board, drawer.getByTestId(`agent-open-${agentId}`).first());
  } else {
    await press(board, list.getByTestId(`agent-open-${agentId}`).first());
  }
  await page.getByTestId("conversation-view").filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
}

/** Waits for the open conversation's messages to be on screen. */
export async function waitForMessages(board: TailscaleBoard): Promise<void> {
  await board.page.getByTestId("conversation-view").getByText(board.lines.ai).waitFor({ state: "visible", timeout: 8_000 });
}

/** The phone's Tailscale goes off: the proxy closes, every open stream drops, every new connection is refused. */
export async function loseHost(board: TailscaleBoard): Promise<void> {
  await board.proxy.close();
}

/** The phone has no network at all: the browser goes offline and every open stream drops. */
export async function loseNetwork(board: TailscaleBoard): Promise<void> {
  await board.page.context().setOffline(true);
  await board.proxy.close();
}

/** Waits until `path` has failed at least `times` times (so the board has already handled the first failure). */
export async function waitForFailures(board: TailscaleBoard, path: string, times: number): Promise<void> {
  await expect.poll(() => board.net.failed(path), {
    message: `${board.tag}: ${path} should have failed at least ${String(times)} time(s)`, timeout: 8_000,
  }).toBeGreaterThanOrEqual(times);
}

const AlertStateSchema = z.object({
  offline: z.array(z.string()),
  banner: z.array(z.string()),
  conversationError: z.array(z.string()),
  tailscale: z.number(),
});
export type AlertState = z.infer<typeof AlertStateSchema>;

const ALERT_STATE_JS = `(() => {
  const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && el.checkVisibility({ opacityProperty: true, visibilityProperty: true }); };
  const texts = (testId) => [...document.querySelectorAll('[data-testid="' + testId + '"]')].filter(shown).map((el) => el.innerText.replace(/\\s+/g, " ").trim());
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let tailscale = 0;
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (parent !== null && shown(parent)) tailscale += (node.nodeValue.match(/Tailscale/g) ?? []).length;
  }
  return { offline: texts("offline-notice"), banner: texts("error-banner"), conversationError: texts("conversation-error"), tailscale };
})()`;

/** What the page shows right now: the yellow offline notice, the red error banners, and how many visible "Tailscale" hints. */
export async function readAlertState(page: Page): Promise<AlertState> {
  await settleRendering(page);
  return AlertStateSchema.parse(await page.evaluate(ALERT_STATE_JS));
}

/** Opens the conversation header menu and presses the item whose whole text is `label` (here「置顶」/ "Pin"). */
export async function pressHeaderMenuItem(board: TailscaleBoard, label: string): Promise<void> {
  await press(board, conversationHeaderMenuTrigger(board.page));
  const menu = board.page.locator('[role="menu"]').filter({ visible: true }).first();
  await menu.waitFor({ state: "visible", timeout: 5_000 });
  await press(board, menu.locator('[role="menuitem"]').filter({ hasText: new RegExp(`^${label}$`, "u") }).first());
}
