import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ConversationSessionIdSchema } from "@orca-board/contract";
import { chromium, type Browser, type Page } from "playwright-core";
import { build as viteBuild } from "vite";
import { z } from "zod";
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
  openAgentConversation,
} from "./board-conversation-u5-test-fixture.ts";
import {
  FakeU12Core,
  U12_AGENT_ID,
  U12_AGENT_SCREEN_MARK,
  U12_PROJECT,
} from "./board-u12-core-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";

export { U12_AGENT_ID, U12_AGENT_SCREEN_MARK, U12_PROJECT };
export const SWIPE_DIFF_FILE_PATH = "src/swipe-drawer-wide-diff.ts";
export const SWIPE_PLAIN_READY_MARK = "SWIPE_DRAWER_PLAIN_READY";

const BOARD_DIR = resolve(import.meta.dirname, "../../board");
const DIFF_TOOL_ID = "toolu_swipe_diff_1";
const SESSION_ID = "sess-swipe-722";
const BASE_MS = Date.parse("2026-12-10T09:00:00.000Z");

const isoAt = (sec: number): string => new Date(BASE_MS + sec * 1_000).toISOString();

function buildWideCodeMarkdown(): string {
  const longSegment =
    "segment_01_segment_02_segment_03_segment_04_segment_05_segment_06_segment_07_segment_08_segment_09_segment_10";
  return [
    "Wide code block for horizontal scroll guard:",
    "",
    "```ts",
    `const swipeWideCodeStart = "SWIPE_CODE_${longSegment}_END_1";`,
    `const swipeWideCodeMiddle = "SWIPE_CODE_${longSegment}_END_2";`,
    `const swipeWideCodeTail = "SWIPE_CODE_${longSegment}_END_3";`,
    "export const swipeWideCodeLines = [swipeWideCodeStart, swipeWideCodeMiddle, swipeWideCodeTail];",
    "```",
  ].join("\n");
}

function buildWideTableMarkdown(): string {
  return [
    "Wide table for horizontal scroll guard:",
    "",
    "| ColumnAlphaWide | ColumnBetaWide | ColumnGammaWide | ColumnDeltaWide | ColumnEpsilonWide | ColumnZetaWide |",
    "| --- | --- | --- | --- | --- | --- |",
    "| alpha_row1_long_value | beta_row1_long_value | gamma_row1_long_value | delta_row1_long_value | epsilon_row1_long_value | zeta_row1_long_value |",
    "| alpha_row2_long_value | beta_row2_long_value | gamma_row2_long_value | delta_row2_long_value | epsilon_row2_long_value | zeta_row2_long_value |",
    "| alpha_row3_long_value | beta_row3_long_value | gamma_row3_long_value | delta_row3_long_value | epsilon_row3_long_value | zeta_row3_long_value |",
  ].join("\n");
}

function buildSwipeConversationJsonl(): string {
  const records: Readonly<Record<string, unknown>>[] = [];
  let sec = 1;
  const pushUser = (content: unknown): void => {
    records.push({ type: "user", timestamp: isoAt(sec), message: { content } });
    sec += 2;
  };
  const pushAssistant = (content: unknown): void => {
    records.push({ type: "assistant", timestamp: isoAt(sec), message: { content } });
    sec += 2;
  };

  for (let i = 1; i <= 5; i += 1) {
    pushUser(`Owner turn ${String(i)} checking mobile swipe layout and vertical scroll height.`);
    pushAssistant([{
      type: "text",
      text: `Assistant reply ${String(i)} provides enough vertical content so the conversation scrolls naturally on a 390x844 mobile viewport.`,
    }]);
  }

  pushAssistant([{ type: "text", text: buildWideCodeMarkdown() }]);
  pushAssistant([{ type: "text", text: buildWideTableMarkdown() }]);

  const longDiffTail =
    "alpha_beta_gamma_delta_epsilon_zeta_eta_theta_iota_kappa_lambda_mu_nu_xi_omicron_pi_rho_sigma";
  pushAssistant([{
    type: "tool_use",
    id: DIFF_TOOL_ID,
    name: "Edit",
    input: {
      file_path: SWIPE_DIFF_FILE_PATH,
      old_string: [
        `const oldWideDiffLine1 = "BEFORE_${longDiffTail}_1";`,
        `const oldWideDiffLine2 = "BEFORE_${longDiffTail}_2";`,
        `const oldWideDiffLine3 = "BEFORE_${longDiffTail}_3";`,
      ].join("\n"),
      new_string: [
        `const newWideDiffLine1 = "AFTER_${longDiffTail}_1";`,
        `const newWideDiffLine2 = "AFTER_${longDiffTail}_2";`,
        `const newWideDiffLine3 = "AFTER_${longDiffTail}_3";`,
        `const newWideDiffLine4 = "AFTER_${longDiffTail}_4";`,
      ].join("\n"),
    },
  }]);
  pushUser([{ type: "tool_result", tool_use_id: DIFF_TOOL_ID, content: "updated" }]);

  for (let i = 1; i <= 5; i += 1) {
    pushUser(`Plain prose follow-up ${String(i)} after horizontal scroll samples.`);
    pushAssistant([{
      type: "text",
      text: `Plain prose response ${String(i)} sits in the lower viewport area without code blocks, tables, or diffs so right swipe gestures start cleanly on plain conversation text.`,
    }]);
  }
  pushAssistant([{
    type: "text",
    text: `${SWIPE_PLAIN_READY_MARK} Final plain paragraph at the bottom of the conversation for touch swipe verification.`,
  }]);
  return `${records.map((item) => JSON.stringify(item)).join("\n")}\n`;
}

export interface TouchSwipeInput {
  readonly fromX: number;
  readonly fromY: number;
  readonly toX: number;
  readonly toY: number;
  readonly steps?: number;
}

async function waitNextFrame(page: Page): Promise<void> {
  await page.evaluate("new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)))");
}

export async function dispatchRealTouchSwipe(page: Page, swipe: TouchSwipeInput): Promise<void> {
  const steps = swipe.steps ?? 10;
  const cdp = await page.context().newCDPSession(page);
  try {
    await waitNextFrame(page);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: Math.round(swipe.fromX), y: Math.round(swipe.fromY), radiusX: 12, radiusY: 12, force: 1, id: 1 }],
    });
    for (let step = 1; step <= steps; step += 1) {
      const ratio = step / steps;
      const x = Math.round(swipe.fromX + (swipe.toX - swipe.fromX) * ratio);
      const y = Math.round(swipe.fromY + (swipe.toY - swipe.fromY) * ratio);
      await waitNextFrame(page);
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x, y, radiusX: 12, radiusY: 12, force: 1, id: 1 }],
      });
    }
    await waitNextFrame(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await cdp.detach();
  }
  await settleFrames(page);
}

const ScrollableTargetSchema = z.object({
  left: z.number(),
  top: z.number(),
  width: z.number(),
  height: z.number(),
  scrollWidth: z.number(),
  clientWidth: z.number(),
  scrollLeft: z.number(),
});

export async function prepareHorizontalScrollTarget(
  page: Page,
  selector: string,
  scrollToMiddle: boolean,
): Promise<z.infer<typeof ScrollableTargetSchema>> {
  const raw: unknown = await page.evaluate(`((sel, toMiddle) => {
    const el = document.querySelector(sel);
    if (el === null) throw new Error("missing target: " + sel);
    el.scrollIntoView({ block: "center", behavior: "instant" });
    el.scrollLeft = toMiddle ? Math.max(0, Math.round((el.scrollWidth - el.clientWidth) / 2)) : 0;
    const rect = el.getBoundingClientRect();
    return {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      scrollLeft: el.scrollLeft,
    };
  })(${JSON.stringify(selector)}, ${JSON.stringify(scrollToMiddle)})`);
  await settleFrames(page);
  return ScrollableTargetSchema.parse(raw);
}

export async function isMobileDrawerOpen(page: Page): Promise<boolean> {
  const raw: unknown = await page.evaluate(`(() => {
    const el = document.querySelector('[data-testid="mobile-drawer-content"]');
    if (el === null || el.hasAttribute("data-closed")) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
  })()`);
  return z.boolean().parse(raw);
}

export interface SwipeDrawerBoardEnv {
  readonly openMobileConversation: () => Promise<Page>;
  readonly openDesktopBoard: () => Promise<Page>;
}

async function openPairedMobileConversation(browser: Browser, server: RunningServer): Promise<Page> {
  const ctx = await browser.newContext({
    viewport: { ...U5_MOBILE },
    hasTouch: true,
    isMobile: true,
    locale: "zh-CN",
  });
  const page = await ctx.newPage();
  const code = await mintBoardPairingCode(server);
  await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(code)}`);
  await page.locator('[data-testid="project-list"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
  await openAgentConversation(page, U12_AGENT_ID);
  await page.getByText(SWIPE_PLAIN_READY_MARK).waitFor({ state: "visible", timeout: 8_000 });
  await settleFrames(page);
  return page;
}

async function openPairedDesktopBoard(browser: Browser, server: RunningServer): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { ...U5_DESKTOP }, locale: "zh-CN" });
  const page = await ctx.newPage();
  const code = await mintBoardPairingCode(server);
  await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(code)}`);
  await page.locator('[data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
  await settleFrames(page);
  return page;
}

async function bootSwipeServerAndBrowser(
  rootDir: string,
  relayPath: string,
  convFile: string,
): Promise<{ readonly server: RunningServer; readonly browser: Browser }> {
  const outDir = join(rootDir, "swipe-board-dist");
  await viteBuild({ root: BOARD_DIR, logLevel: "silent", build: { outDir, emptyOutDir: true } });
  const locator: SessionLocatorPort = {
    locate: () => Promise.resolve({
      kind: "located",
      session: {
        provider: "claude_code",
        sessionId: ConversationSessionIdSchema.parse(SESSION_ID),
        filePath: convFile,
        fullFilePath: null,
        fileExists: true,
      },
    }),
  };
  const server = await bootWithBoardClock((now) => startServer({
    boardDistDir: outDir,
    configOptions: {
      env: {
        ORCA_HOME: join(rootDir, "orca-home"),
        ORCA_PORT: "0",
        ORCA_HC_BIN: relayPath,
        HC_SESSION: "isolated-swipe-722-e2e",
        XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"),
        XDG_DATA_HOME: join(rootDir, "xdg-data"),
      },
    },
    sessionLocator: locator,
    now,
  }));
  const executablePath = resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() });
  const browser = await chromium.launch({ executablePath, headless: true, args: [...CHROMIUM_LAUNCH_ARGS] });
  return { server, browser };
}

export async function withSwipeDrawerBoard(run: (env: SwipeDrawerBoardEnv) => Promise<void>): Promise<void> {
  const rootDir = realpathSync(mkdtempSync(join(tmpdir(), "orca-swipe-722-")));
  const core = await FakeU12Core.start(rootDir);
  const convFile = join(rootDir, `${SESSION_ID}.jsonl`);
  writeFileSync(convFile, buildSwipeConversationJsonl(), "utf8");
  let runtime: { readonly server: RunningServer; readonly browser: Browser } | null = null;
  try {
    runtime = await bootSwipeServerAndBrowser(rootDir, core.writeRelay(rootDir), convFile);
    const { server, browser } = runtime;
    await run({
      openMobileConversation: () => openPairedMobileConversation(browser, server),
      openDesktopBoard: () => openPairedDesktopBoard(browser, server),
    });
  } finally {
    await runtime?.browser.close();
    await runtime?.server.stop();
    await core.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
}
