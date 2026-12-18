import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { build as viteBuild } from "vite";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { CHROMIUM_LAUNCH_ARGS, bootWithBoardClock, expandCollapsedProjects, resolveBoardBrowserExecutable } from "./board-browser-test-fixture.ts";
import {
  collectStopSweepFailures, createSweepSessionLocator, mintBoardLoginCode, readDetailHeaderHeight,
  readScrollBox, readSendVisual, readStopErrorClipMetrics, readTerminalHeaderMetrics,
  writeReviewSweepFakeHc, type SweepFailure,
} from "./board-composer-review-test-fixture.ts";
import { settleFrames } from "./board-composer-test-fixture.ts";
import { createSeg3E2eFixture } from "./board-seg3-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";

const BOARD_DIR = resolve(import.meta.dirname, "../../board");
const tempDirs: string[] = [];
const SWEEP_WIDTHS = [...Array(129).keys()].map((i) => 320 + i * 10);

let sharedDistDir = "";
let sharedBrowser: Browser | null = null;
let sharedSweepRootDir = "";
let sharedSweepServer: RunningServer | null = null;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function verifyMultilineScrollAndResize(page: Page, convFile: string): Promise<void> {
  const initial = await readScrollBox(page);
  expect(initial.scrollHeight).toBeGreaterThan(initial.clientHeight + 200);
  expect(initial.scrollHeight - initial.scrollTop - initial.clientHeight).toBeLessThanOrEqual(2);

  const textarea = page.getByTestId("composer-textarea");
  await textarea.click();
  for (let i = 1; i <= 6; i += 1) {
    await textarea.pressSequentially(`第 ${String(i)} 行`);
    if (i < 6) await textarea.press("Shift+Enter");
  }

  const afterGrow = await readScrollBox(page);
  expect(afterGrow.clientHeight, "输入框长高后对话区可见高度变小").toBeLessThan(initial.clientHeight - 40);
  expect(afterGrow.scrollHeight - afterGrow.scrollTop - afterGrow.clientHeight, "输入多行撑高输入框后对话仍在底部").toBeLessThanOrEqual(2);

  appendFileSync(convFile, `${JSON.stringify({
    type: "assistant",
    timestamp: "2026-12-07T10:02:00.000Z",
    message: { content: [{ type: "text", text: "AFTER_MULTILINE_LIVE_MSG" }] },
  })}\n`, "utf8");
  await page.getByText("AFTER_MULTILINE_LIVE_MSG").waitFor({ state: "visible" });
  const afterNewMsg = await readScrollBox(page);
  expect(afterNewMsg.scrollHeight - afterNewMsg.scrollTop - afterNewMsg.clientHeight).toBeLessThanOrEqual(2);

  const readTextareaHeight = async (): Promise<number> => z.number().parse(
    await page.evaluate("document.querySelector('[data-testid=\"composer-textarea\"]').getBoundingClientRect().height"),
  );
  await textarea.fill("这是一段会在窄屏折行的长草稿内容 ".repeat(10));
  await settleFrames(page);
  const wideWrappedHeight = await readTextareaHeight();
  let narrowWrappedHeight = wideWrappedHeight;
  for (const width of [900, 390, 640, 390, 1440]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
    await settleFrames(page);
    if (width === 390) narrowWrappedHeight = await readTextareaHeight();
  }
  const restoredWideHeight = await readTextareaHeight();
  expect(narrowWrappedHeight, "窄屏折行后输入框高度比宽屏高").toBeGreaterThan(wideWrappedHeight + 10);
  expect(Math.abs(restoredWideHeight - wideWrappedHeight), "恢复宽屏后输入框高度回缩").toBeLessThanOrEqual(2);
  const windowErrors: unknown = await page.evaluate("window.__orcaWindowErrors ?? []");
  expect(z.array(z.string()).parse(windowErrors)).toEqual([]);
}

async function verifyStopConfirmEscAndHint(page: Page): Promise<void> {
  await page.getByTestId("composer-textarea").fill("");
  const beforeHeight = await readDetailHeaderHeight(page);
  await page.getByTestId("stop-agent-button").click();
  const dialog = page.getByTestId("stop-confirm-dialog");
  await dialog.waitFor({ state: "visible" });

  expect(
    await page.evaluate(`(() => {
      const dialogEl = document.querySelector('[data-testid="stop-confirm-dialog"]');
      return dialogEl !== null && dialogEl.contains(document.activeElement);
    })()`),
    "点叫停后焦点自动移进确认弹窗内",
  ).toBe(true);
  expect(await page.evaluate("document.activeElement?.getAttribute('data-testid')")).toBe("stop-cancel-button");

  const afterHeight = await readDetailHeaderHeight(page);
  expect(Math.abs(afterHeight - beforeHeight)).toBeLessThanOrEqual(1);
  expect(await dialog.textContent()).toContain("这会发送停止按键，不会杀掉进程。");

  await page.keyboard.press("Escape");
  await expect.poll(() => dialog.isVisible(), { timeout: 2_000 }).toBe(false);
  await expect.poll(() => page.evaluate("document.activeElement?.getAttribute('data-testid')"), { timeout: 2_000 }).toBe("stop-agent-button");

  await page.getByTestId("stop-agent-button").click();
  await dialog.waitFor({ state: "visible" });
  await page.getByTestId("stop-cancel-button").click();
  await expect.poll(() => dialog.isVisible(), { timeout: 2_000 }).toBe(false);
  await expect.poll(() => page.evaluate("document.activeElement?.getAttribute('data-testid')"), { timeout: 2_000 }).toBe("stop-agent-button");
}

async function verifySendingVisualState(page: Page): Promise<void> {
  const textarea = page.getByTestId("composer-textarea");
  await textarea.fill(" ");
  const disabledSendVisual = await readSendVisual(page);

  let releaseSend = (): void => undefined;
  const gate = new Promise<void>((r) => { releaseSend = r; });
  let resolveContinued = (): void => undefined;
  const continued = new Promise<void>((r) => { resolveContinued = r; });
  await page.route("**/api/agents/*/messages", async (route) => {
    await gate;
    await route.continue();
    resolveContinued();
  });

  await textarea.fill("Sending visual check");
  const readyVisual = await readSendVisual(page);
  await page.getByTestId("composer-send-button").click();
  await expect.poll(() => page.getByTestId("composer-send-button").getAttribute("aria-label"), { timeout: 2_000 }).toBe("发送中…");

  const sendingVisual = await readSendVisual(page);
  expect(sendingVisual.svgHtml).not.toBe(disabledSendVisual.svgHtml);
  expect(sendingVisual.svgHtml).not.toBe(readyVisual.svgHtml);
  expect(sendingVisual.backgroundColor !== readyVisual.backgroundColor || sendingVisual.color !== readyVisual.color).toBe(true);

  releaseSend();
  await continued;
  await page.unroute("**/api/agents/*/messages");
  await page.getByText("Sending visual check").waitFor({ state: "visible" });
}

async function ensureSharedSweepServer(): Promise<RunningServer> {
  if (sharedSweepServer !== null) return sharedSweepServer;
  const rootDir = mkdtempSync(join(tmpdir(), "orca-board-sweep-shared-"));
  try {
    const server = await bootWithBoardClock((now) => startServer({
      boardDistDir: sharedDistDir, now,
      configOptions: {
        env: {
          ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: writeReviewSweepFakeHc(rootDir, join(rootDir, "repo")),
          HC_SESSION: "isolated-sweep-shared", XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
        },
      },
      sessionLocator: createSweepSessionLocator(join(rootDir, "sess-sweep.jsonl")),
    }));
    sharedSweepRootDir = rootDir;
    sharedSweepServer = server;
    return server;
  } catch (error) {
    rmSync(rootDir, { recursive: true, force: true });
    throw error;
  }
}

async function runAgentWidthSweep(locale: "zh-CN" | "en", agentAddress: "t_long" | "t_short"): Promise<readonly SweepFailure[]> {
  if (sharedBrowser === null) throw new Error("browser not initialized");
  const server = await ensureSharedSweepServer();
  const context = await sharedBrowser.newContext({ viewport: { width: 1440, height: 900 }, locale });
  const page = await context.newPage();
  try {
    await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintBoardLoginCode(server))}`);
    await expandCollapsedProjects(page);
    await page.getByTestId("sidebar-project-list").getByTestId(`agent-open-m1:${agentAddress}`).click();
    await page.getByText("SWEEP_READY_LINE").waitFor({ state: "visible" });
    await page.getByTestId("stop-agent-button").waitFor({ state: "visible" });
    return await collectStopSweepFailures(page, SWEEP_WIDTHS);
  } finally {
    await context.close();
  }
}

beforeAll(async () => {
  sharedDistDir = mkdtempSync(join(tmpdir(), "orca-board-review-dist-"));
  await viteBuild({ root: BOARD_DIR, logLevel: "silent", build: { outDir: sharedDistDir, emptyOutDir: true } });
  sharedBrowser = await chromium.launch({
    executablePath: resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() }),
    headless: true, args: [...CHROMIUM_LAUNCH_ARGS],
  });
});

afterAll(async () => {
  const [server, browser, sweepRootDir, distDir] = [sharedSweepServer, sharedBrowser, sharedSweepRootDir, sharedDistDir];
  [sharedSweepServer, sharedBrowser, sharedSweepRootDir, sharedDistDir] = [null, null, "", ""];
  try {
    try { if (server !== null) await server.stop(); }
    finally { if (browser !== null) await browser.close(); }
  } finally {
    try { if (sweepRootDir !== "") rmSync(sweepRootDir, { recursive: true, force: true }); }
    finally { if (distDir !== "") rmSync(distDir, { recursive: true, force: true }); }
  }
});

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

async function runWithSeg3Server(
  prefix: string,
  sessionName: string,
  viewport: { readonly width: number; readonly height: number },
  fn: (page: Page, convFile: string) => Promise<void>,
): Promise<void> {
  if (sharedBrowser === null) throw new Error("browser not initialized");
  const rootDir = makeTempDir(prefix);
  const fixture = createSeg3E2eFixture(rootDir);
  const server = await bootWithBoardClock((now) => startServer({
    boardDistDir: sharedDistDir, now,
    configOptions: {
      env: {
        ORCA_HOME: fixture.orcaHome, ORCA_PORT: "0", ORCA_HC_BIN: fixture.fakeHcBin,
        HC_SESSION: sessionName, XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
      },
    },
    sessionLocator: fixture.sessionLocator,
  }));
  const context = await sharedBrowser.newContext({ viewport, locale: "zh-CN" });
  const page = await context.newPage();
  try {
    await page.addInitScript(`(() => { window.__orcaWindowErrors = []; window.addEventListener("error", (e) => { window.__orcaWindowErrors.push(String(e.message || e.error || "unknown error")); }); })()`);
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => { pageErrors.push(err.message); });
    await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintBoardLoginCode(server))}`);
    const list = page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first();
    await list.waitFor({ state: "visible" });
    await expandCollapsedProjects(list);
    await list.getByTestId("agent-open-m1:t1").click();
    await page.getByText("History message #55").waitFor({ state: "visible" });
    await fn(page, fixture.convFile);
    expect(pageErrors).toEqual([]);
  } finally {
    await context.close();
    await server.stop();
  }
}

it("审查复现：输入多行撑高输入框后对话仍在底部、ResizeObserver 不报错、叫停 Esc 限在确认条内且有可见提示、发送中有视觉反馈", async () => {
  let completed = false;
  await runWithSeg3Server("orca-board-composer-review-", "isolated-board-composer-review", { width: 1440, height: 900 }, async (page, convFile) => {
    await verifyMultilineScrollAndResize(page, convFile);
    await verifyStopConfirmEscAndHint(page);
    await verifySendingVisualState(page);
    completed = true;
  });
  expect(completed).toBe(true);
});

it("审查复现：叫停失败报错完整可见且不被裁、报错后仍可重按叫停", async () => {
  await runWithSeg3Server("orca-board-stop-err-", "isolated-board-stop-err", { width: 1440, height: 900 }, async (page) => {
    await page.route((url) => decodeURIComponent(url.pathname) === "/api/agents/m1:t1/interrupt", (route) => route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({
        defined: true, status: 409, code: "AGENT_NOT_RUNNING", message: "AGENT_NOT_RUNNING",
        data: { params: { agentId: "m1:t1" }, retryable: false, aiHint: "agent_not_running" },
      }),
    }));
    for (const vp of [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const) {
      await page.setViewportSize(vp);
      await page.getByTestId("stop-agent-button").click();
      await page.getByTestId("stop-confirm-button").click();
      await page.getByTestId("stop-error").waitFor({ state: "visible" });
      const m = await readStopErrorClipMetrics(page);
      expect(m.rendered, `${String(vp.width)}px 报错前有 ▲`).toContain("▲");
      expect(m.outOfViewport, `${String(vp.width)}px 报错不出视口`).toBe(false);
      expect(m.clippedAncestors, `${String(vp.width)}px 报错不被容器裁掉`).toEqual([]);
      expect(m.errorElScrollWidth, `${String(vp.width)}px 报错水平不被裁`).toBeLessThanOrEqual(m.errorElClientWidth + 1);
    }
    await page.getByTestId("stop-agent-button").click();
    await page.getByTestId("stop-confirm-dialog").waitFor({ state: "visible" });
    await page.keyboard.press("Escape");
  });
});

it("审查复现：窄屏实时终端画面页头无水平溢出（名字、副标题与操作按钮都在视口内）", async () => {
  await runWithSeg3Server("orca-board-plain-term-", "isolated-board-plain-term", { width: 390, height: 844 }, async (page) => {
    await page.getByTestId("mobile-drawer-trigger").click();
    const drawer = page.getByTestId("mobile-drawer-content");
    await drawer.waitFor({ state: "visible" });
    const toggle = drawer.locator('[data-testid^="plain-terminals-toggle-"]').first();
    if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
    await drawer.getByRole("button", { name: "查看终端 dev-shell 的画面" }).click();
    await page.getByTestId("terminal-live-screen").filter({ hasText: "PLAIN_TERMINAL_SCREEN_OK" }).waitFor({ state: "visible" });
    const th = await readTerminalHeaderMetrics(page);
    expect(th.headerScrollWidth).toBeLessThanOrEqual(th.headerClientWidth + 1);
    expect(th.htmlScrollWidth).toBeLessThanOrEqual(th.htmlClientWidth);
    expect(th.metaBox.top, "副标题在名字下方").toBeGreaterThanOrEqual(th.titleBox.bottom - 2);
    const checks = [
      { label: "title", box: th.titleBox },
      { label: "meta", box: th.metaBox },
      ...th.buttonBoxes.map((box, idx) => ({ label: `button-${String(idx)}`, box })),
    ];
    for (const item of checks) {
      expect(item.box.left, `终端页头 ${item.label} 不出左屏`).toBeGreaterThanOrEqual(-0.5);
      expect(item.box.right, `终端页头 ${item.label} 不出右屏`).toBeLessThanOrEqual(390 + 0.5);
    }
  });
});

it("审查复现：zh-CN 长名（带标签）320–1600px 每 10px 扫宽，叫停确认弹窗完整在视口内、两键可点、页头高度差 ≤1px", async () => {
  expect(await runAgentWidthSweep("zh-CN", "t_long")).toEqual([]);
});

it("审查复现：zh-CN 短名（ai）320–1600px 每 10px 扫宽，叫停确认弹窗完整在视口内、两键可点、页头高度差 ≤1px", async () => {
  expect(await runAgentWidthSweep("zh-CN", "t_short")).toEqual([]);
});

it("审查复现：en 长名（带标签）320–1600px 每 10px 扫宽，叫停确认弹窗完整在视口内、两键可点、页头高度差 ≤1px", async () => {
  expect(await runAgentWidthSweep("en", "t_long")).toEqual([]);
});

it("审查复现：en 短名（ai）320–1600px 每 10px 扫宽，叫停确认弹窗完整在视口内、两键可点、页头高度差 ≤1px", async () => {
  expect(await runAgentWidthSweep("en", "t_short")).toEqual([]);
});
