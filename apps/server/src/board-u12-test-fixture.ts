import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ConversationSessionIdSchema, parseJson } from "@orca-board/contract";
import { build as viteBuild } from "vite";
import { z } from "zod";
import { chromium, type Browser, type Page } from "playwright-core";
import { startServer, type RunningServer } from "./index.ts";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import {
  CHROMIUM_LAUNCH_ARGS,
  bootWithBoardClock,
  mintBoardPairingCode,
  resolveBoardBrowserExecutable,
} from "./board-browser-test-fixture.ts";
import { settleFrames } from "./board-composer-test-fixture.ts";
import {
  U5_DESKTOP,
  U5_MOBILE,
  conversationHeaderMenuTrigger,
  expandAllIn,
  type U5Locale,
  type U5Viewport,
} from "./board-conversation-u5-test-fixture.ts";
import {
  FakeU12Core,
  U12_AGENT_ID,
  U12_AGENT_NAME,
  U12_AGENT_SCREEN_MARK,
  U12_PLAIN_ADDR,
  U12_PLAIN_ID,
  U12_PLAIN_NAME,
  U12_PLAIN_SCREEN_MARK,
  U12_PROJECT,
} from "./board-u12-core-test-fixture.ts";

export {
  U12_AGENT_ID,
  U12_AGENT_NAME,
  U12_AGENT_SCREEN_MARK,
  U12_PLAIN_ADDR,
  U12_PLAIN_ID,
  U12_PLAIN_NAME,
  U12_PLAIN_SCREEN_MARK,
  U12_PROJECT,
};
export { U12_AGENT_ADDR } from "./board-u12-core-test-fixture.ts";

export const U12_MOBILE: U5Viewport = U5_MOBILE;
export const U12_DESKTOP: U5Viewport = U5_DESKTOP;
export const U12_LAST_REPLY_MARK = "U12_CURRENT_REPLY_READY";
export const U12_OLD_SESSION_REPLY = "U12_OLD_SESSION_1_REPLY";

interface U12SessionMock {
  readonly sessionId: string;
  readonly order: number;
  readonly startedAt: string;
  readonly lastActivityAt: string;
  readonly title: string | null;
  readonly isCurrent: boolean;
}

const U12_MOCK_SESSIONS: readonly U12SessionMock[] = [
  {
    sessionId: "sess-u12-1", order: 1,
    startedAt: "2026-03-04T09:15:00.000Z", lastActivityAt: "2026-08-19T14:40:00.000Z",
    title: "Viewport spacing audit", isCurrent: false,
  },
  {
    sessionId: "sess-u12-2", order: 2,
    startedAt: "2026-04-06T10:22:00.000Z", lastActivityAt: "2026-09-25T16:51:00.000Z",
    title: null, isCurrent: false,
  },
  {
    sessionId: "sess-u12-3", order: 3,
    startedAt: "2026-05-07T11:33:00.000Z", lastActivityAt: "2026-11-28T18:59:00.000Z",
    title: "Header safe area check", isCurrent: true,
  },
];

const BOARD_DIR = resolve(import.meta.dirname, "../../board");

async function installSessionsMock(page: Page): Promise<void> {
  const SnapshotSchema = z.record(z.string(), z.unknown());
  let latestSnapshot: z.infer<typeof SnapshotSchema> | null = null;
  await page.route((url) => decodeURIComponent(url.pathname) === `/api/agents/${U12_AGENT_ID}/conversation`, async (route) => {
    const sid = new URL(route.request().url()).searchParams.get("sessionId");
    if (sid === "sess-u12-1" && latestSnapshot !== null) {
      const oldBody = {
        ...latestSnapshot,
        sessionId: "sess-u12-1",
        isCurrentSession: false,
        hasPreviousSessions: true,
        olderCursor: null,
        hasMoreOlder: false,
        blocks: [{
          kind: "assistant_reply", id: "blk-u12-old-1", sessionId: "sess-u12-1",
          timestamp: "2026-03-04T09:16:00.000Z", text: U12_OLD_SESSION_REPLY,
          isError: false, truncated: false, outputId: null,
        }],
      };
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(oldBody) });
      return;
    }
    const resp = await route.fetch();
    const json = parseJson(await resp.text(), SnapshotSchema);
    latestSnapshot = json;
    await route.fulfill({ status: resp.status(), headers: resp.headers(), body: JSON.stringify(json) });
  });
  await page.route((url) => decodeURIComponent(url.pathname) === `/api/agents/${U12_AGENT_ID}/conversation/sessions`, (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      agentId: U12_AGENT_ID,
      serverTime: "2026-12-10T10:00:00.000Z",
      currentSessionId: "sess-u12-3",
      sessions: U12_MOCK_SESSIONS,
    }),
  }));
}

export interface U12BoardEnv {
  readonly core: FakeU12Core;
  readonly openPage: (options: { readonly viewport: U5Viewport; readonly locale: U5Locale; readonly mockSessions?: boolean }) => Promise<Page>;
}

async function openU12PairedPage(
  browser: Browser,
  server: RunningServer,
  opts: { readonly viewport: U5Viewport; readonly locale: U5Locale; readonly mockSessions?: boolean },
): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { ...opts.viewport }, locale: opts.locale, timezoneId: "UTC" });
  const page = await ctx.newPage();
  if (opts.mockSessions === true) await installSessionsMock(page);
  const code = await mintBoardPairingCode(server);
  await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(code)}`);
  const listLocator = page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true });
  await listLocator.first().waitFor({ state: "visible", timeout: 8_000 });
  await page.mouse.move(opts.viewport.width - 1, opts.viewport.height - 1);
  return page;
}

export async function withU12Board(run: (env: U12BoardEnv) => Promise<void>): Promise<void> {
  const rootDir = realpathSync(mkdtempSync(join(tmpdir(), "orca-u12-649-")));
  const core = await FakeU12Core.start(rootDir);
  const convFile = join(rootDir, "sess-u12-3.jsonl");
  const lines = [
    JSON.stringify({ type: "user", timestamp: "2026-05-07T11:33:00.000Z", message: { content: "Check U12 terminal and sessions." } }),
    JSON.stringify({ type: "assistant", timestamp: "2026-05-07T11:34:00.000Z", message: { content: [{ type: "text", text: U12_LAST_REPLY_MARK }] } }),
  ];
  writeFileSync(convFile, `${lines.join("\n")}\n`, "utf8");
  const sessionLocator: SessionLocatorPort = {
    locate: () => Promise.resolve({
      kind: "located",
      session: { provider: "claude_code", sessionId: ConversationSessionIdSchema.parse("sess-u12-3"), filePath: convFile, fullFilePath: null, fileExists: true },
    }),
  };
  let server: RunningServer | null = null;
  let browser: Browser | null = null;
  try {
    const distDir = join(rootDir, "board-dist");
    await viteBuild({ root: BOARD_DIR, logLevel: "silent", build: { outDir: distDir, emptyOutDir: true } });
    const env = {
      ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: core.writeRelay(rootDir),
      HC_SESSION: "isolated-u12-649-e2e", XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
    };
    server = await bootWithBoardClock((now) => startServer({ boardDistDir: distDir, configOptions: { env }, sessionLocator, now }));
    browser = await chromium.launch({
      executablePath: resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() }),
      headless: true,
      args: [...CHROMIUM_LAUNCH_ARGS],
    });
    const [liveServer, liveBrowser] = [server, browser];
    await run({ core, openPage: (opts) => openU12PairedPage(liveBrowser, liveServer, opts) });
  } finally {
    await browser?.close();
    await server?.stop();
    await core.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
}

export async function openPlainTerminalFromList(page: Page, terminalId: string, terminalName: string): Promise<void> {
  const list = page.locator('[data-testid="sidebar-project-list"], [data-testid="project-list"]').filter({ visible: true }).first();
  const useDrawer = (await list.count()) === 0;
  let scope = list;
  if (useDrawer) {
    await page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).first().click();
    scope = page.locator('[role="dialog"]').filter({ visible: true }).first();
    await scope.waitFor({ state: "visible", timeout: 5_000 });
  }
  await expandAllIn(scope);
  const row = scope.getByTestId(`plain-terminal-row-${terminalId}`).first();
  await row.waitFor({ state: "visible", timeout: 5_000 });
  const openBtn = row.locator("button").filter({ hasText: terminalName }).first();
  await openBtn.click();
  if (useDrawer) await scope.waitFor({ state: "hidden", timeout: 4_000 });
  await page.getByTestId("terminal-screen-view").waitFor({ state: "visible", timeout: 5_000 });
}

export async function openConversationMenuEntry(page: Page, pattern: RegExp): Promise<void> {
  const trigger = conversationHeaderMenuTrigger(page);
  await trigger.waitFor({ state: "visible", timeout: 5_000 });
  await trigger.click();
  const menu = page.locator('[role="menu"]').filter({ visible: true }).first();
  await menu.waitFor({ state: "visible", timeout: 5_000 });
  await menu.locator('[role="menuitem"]').filter({ hasText: pattern }).first().click();
  await menu.waitFor({ state: "hidden", timeout: 5_000 });
}

const HeaderBtnSchema = z.object({
  testId: z.string(), ariaLabel: z.string(), title: z.string(), text: z.string(),
  left: z.number(), right: z.number(), hasMenuPopup: z.boolean(),
});

const StageHeaderSchema = z.object({
  top: z.number(), bottom: z.number(), left: z.number(), right: z.number(),
  titleText: z.string(), titleLeft: z.number(), titleBottom: z.number(),
  metaText: z.string(), metaTop: z.number(),
  buttons: z.array(HeaderBtnSchema),
});

export type StageHeaderInfo = z.infer<typeof StageHeaderSchema>;

export async function readStageHeader(page: Page): Promise<StageHeaderInfo> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {
    const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; };
    const headers = [...document.querySelectorAll("header")].filter((h) => shown(h) && h.closest('aside, [role="dialog"]') === null);
    const header = headers[0] ?? null;
    if (header === null) throw new Error("missing visible stage header");
    const norm = (s) => s.replace(/\\s+/g, " ").trim();
    const titleEl = header.querySelector("h1, h2, h3, [role='heading']");
    if (titleEl === null) throw new Error("missing heading in stage header");
    const [hr, tr] = [header.getBoundingClientRect(), titleEl.getBoundingClientRect()];
    const metaNodes = [];
    const walker = document.createTreeWalker(header, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
      const el = n.parentElement;
      if (el === null || !shown(el) || titleEl.contains(el) || el.closest('button, [role="button"]') !== null) continue;
      const txt = norm(n.data);
      if (txt.length > 0) metaNodes.push({ el, txt });
    }
    const buttons = [...header.querySelectorAll('button, [role="button"]')].filter(shown).map((b) => {
      const br = b.getBoundingClientRect();
      return {
        testId: b.getAttribute("data-testid") ?? "",
        ariaLabel: (b.getAttribute("aria-label") ?? "").trim(),
        title: (b.getAttribute("title") ?? "").trim(),
        text: norm(b.textContent ?? ""),
        left: br.left, right: br.right,
        hasMenuPopup: b.getAttribute("aria-haspopup") === "menu",
      };
    });
    return {
      top: hr.top, bottom: hr.bottom, left: hr.left, right: hr.right,
      titleText: norm(titleEl.textContent ?? ""), titleLeft: tr.left, titleBottom: tr.bottom,
      metaText: norm(metaNodes.map((m) => m.txt).join(" ")),
      metaTop: metaNodes.length > 0 ? Math.min(...metaNodes.map((m) => m.el.getBoundingClientRect().top)) : 0,
      buttons,
    };
  })()`);
  return StageHeaderSchema.parse(raw);
}

const ViewportBoundsSchema = z.object({
  innerHeight: z.number(), scrollHeight: z.number(), scrollWidth: z.number(), clientWidth: z.number(), scrollY: z.number(),
});

export async function readViewportBounds(page: Page): Promise<z.infer<typeof ViewportBoundsSchema>> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`({
    innerHeight: window.innerHeight,
    scrollHeight: document.documentElement.scrollHeight,
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    scrollY: window.scrollY,
  })`);
  return ViewportBoundsSchema.parse(raw);
}

export async function hasVisibleComposerInput(page: Page): Promise<boolean> {
  return (await page.locator('[data-testid="composer-textarea"], textarea:not([data-testid="terminal-input-proxy"])').filter({ visible: true }).count()) > 0;
}
