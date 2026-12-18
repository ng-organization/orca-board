import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser, type Locator, type Page } from "playwright-core";
import { build as viteBuild } from "vite";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { CHROMIUM_LAUNCH_ARGS, bootWithBoardClock, mintBoardPairingCode, resolveBoardBrowserExecutable } from "./board-browser-test-fixture.ts";
import { createSeg3E2eFixture } from "./board-seg3-test-fixture.ts";
import { startServer } from "./index.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const BOARD_DIR = resolve(REPO_ROOT, "apps/board");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}


async function readHtmlOverflow(page: Page): Promise<number> {
  return z.number().parse(
    await page.locator("html").evaluate((rawEl: unknown) => {
      if (typeof rawEl === "object" && rawEl !== null && "scrollWidth" in rawEl && "clientWidth" in rawEl) {
        return Number(rawEl.scrollWidth) - Number(rawEl.clientWidth);
      }
      return 9999;
    }),
  );
}

const SymbolAlignSchema = z.object({
  symPipeRight: z.number(),
  ascPipeRight: z.number(),
  symOverflow: z.string(),
});

async function readNonAsciiSymbolAlignment(page: Page): Promise<z.infer<typeof SymbolAlignSchema>> {
  const raw: unknown = await page.evaluate(`(() => {
    const screen = document.querySelector('[data-testid="terminal-live-screen"]');
    const rows = Array.from(screen?.querySelectorAll(".terminal-live-row") ?? []);
    const symRow = rows.find((r) => r.textContent?.startsWith("SYM: "));
    const ascRow = rows.find((r) => r.textContent?.startsWith("ASC: "));
    const symSpans = Array.from(symRow?.querySelectorAll("span") ?? []);
    const ascSpans = Array.from(ascRow?.querySelectorAll("span") ?? []);
    const symPipe = symSpans.find((s) => s.textContent?.endsWith("|"));
    const ascPipe = ascSpans.find((s) => s.textContent?.endsWith("|"));
    const symCell = symSpans.find((s) => s.textContent === "⏺") ?? symPipe;
    return {
      symPipeRight: symPipe ? symPipe.getBoundingClientRect().right : -1,
      ascPipeRight: ascPipe ? ascPipe.getBoundingClientRect().right : -2,
      symOverflow: symCell ? getComputedStyle(symCell).overflow : "missing",
    };
  })()`);
  return SymbolAlignSchema.parse(raw);
}

async function verifyPlainTerminalFlow(page: Page): Promise<void> {
  const sidebar = page.getByTestId("sidebar-project-list");
  await sidebar.locator('[data-testid^="project-row-"]').first().waitFor({ state: "visible" });
  const collapsed = sidebar.locator('[data-testid^="project-row-"] [aria-expanded="false"]');
  while ((await collapsed.count()) > 0) await collapsed.first().click();
  const toggle = sidebar.locator('[data-testid^="plain-terminals-toggle-"]').first();
  await toggle.waitFor({ state: "visible" });
  expect(await toggle.getAttribute("aria-expanded")).toBe("false");
  await toggle.click();
  await sidebar.getByRole("button", { name: "查看终端 dev-shell 的画面" }).click();
  await page.getByTestId("terminal-live-screen").filter({ hasText: "PLAIN_TERMINAL_SCREEN_OK" }).waitFor({ state: "visible" });
  const text = (await page.getByTestId("terminal-live-screen").innerText()).replaceAll("\u00a0", " ");
  expect(text).toContain("PLAIN_TERMINAL_SCREEN_OK");
  expect(text).toContain("100% done");
  expect(text).toContain("CLEAN_BIDI");
  const align = await readNonAsciiSymbolAlignment(page);
  expect(align.symPipeRight).toBeGreaterThan(0);
  expect(Math.abs(align.symPipeRight - align.ascPipeRight)).toBeLessThan(0.5);
  expect(align.symOverflow).toBe("visible");
}

const ScrollMetricsSchema = z.object({
  scrollHeight: z.number(),
  scrollTop: z.number(),
});

async function verifySseReconnectAndChatBlocks(page: Page, convFile: string): Promise<void> {
  let sseAttempts = 0;
  const matchSse = (url: URL): boolean =>
    decodeURIComponent(url.pathname) === "/api/agents/m1:t1/conversation/events";
  await page.route(matchSse, async (route) => {
    sseAttempts += 1;
    if (sseAttempts === 1) {
      await route.fulfill({
        status: 200,
        contentType: "text/event-stream",
        body: "",
      });
      return;
    }
    if (sseAttempts === 2) {
      appendFileSync(
        convFile,
        `${JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-07T10:01:06.000Z",
          message: { content: [{ type: "text", text: "RECONNECT_MISSED_MSG" }] },
        })}\n`,
        "utf8",
      );
    }
    await route.continue();
  });

  await page.getByTestId("sidebar-project-list").getByTestId("agent-open-m1:t1").click();
  await page.getByText("Ready for review").waitFor({ state: "visible" });
  await page.getByText("RECONNECT_MISSED_MSG").waitFor({ state: "visible" });

  appendFileSync(
    convFile,
    `${JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-07T10:01:07.000Z",
      message: { content: [{ type: "text", text: "LIVE_AFTER_RECONNECT_MSG" }] },
    })}\n`,
    "utf8",
  );
  await page.getByText("LIVE_AFTER_RECONNECT_MSG").waitFor({ state: "visible" });
  await page.unroute(matchSse);
  expect(sseAttempts).toBeGreaterThanOrEqual(2);
}

async function verifyDiffTruncationAndScrollPreservation(page: Page): Promise<void> {
  expect(await page.getByText("Internal reasoning hidden by default").count()).toBe(0);
  await page.locator('[data-testid^="thinking-toggle-"]').first().click();
  await page.getByText("Internal reasoning hidden by default").waitFor({ state: "visible" });

  await page.locator('[data-testid^="tool-toggle-"]').first().click();
  await page.getByTestId("file-diff-view").waitFor({ state: "visible" });
  expect(await page.getByTestId("file-diff-view").textContent()).toContain("-const oldVal = 1;");
  expect(await page.getByTestId("file-diff-view").textContent()).toContain("+const newVal = 2;");
  await page.getByTestId("load-full-output-button").click();
  await page.getByTestId("loaded-full-output").waitFor({ state: "visible" });
  expect(await page.getByTestId("loaded-full-output").textContent()).toContain("LONG_TOOL_TAIL_MARKER");

  const scrollMetricsBefore = ScrollMetricsSchema.parse(
    await page.getByTestId("conversation-scroll").evaluate((rawEl: unknown) => {
      if (typeof rawEl === "object" && rawEl !== null && "scrollTop" in rawEl && "scrollHeight" in rawEl) {
        Object.assign(rawEl, { scrollTop: 120 });
        return { scrollHeight: Number(rawEl.scrollHeight), scrollTop: Number(rawEl.scrollTop) };
      }
      return { scrollHeight: 0, scrollTop: 0 };
    }),
  );
  await page.getByTestId("load-older-button").click();
  await page.getByText("History message #1", { exact: true }).waitFor({ state: "visible" });
  const scrollMetricsAfter = ScrollMetricsSchema.parse(
    await page.getByTestId("conversation-scroll").evaluate((rawEl: unknown) => {
      if (typeof rawEl === "object" && rawEl !== null && "scrollTop" in rawEl && "scrollHeight" in rawEl) {
        return { scrollHeight: Number(rawEl.scrollHeight), scrollTop: Number(rawEl.scrollTop) };
      }
      return { scrollHeight: 0, scrollTop: 0 };
    }),
  );
  expect(scrollMetricsAfter.scrollHeight).toBeGreaterThan(scrollMetricsBefore.scrollHeight);
  expect(scrollMetricsAfter.scrollTop).toBeGreaterThan(scrollMetricsBefore.scrollTop);
}

async function verifySendImageRetryDeliveryAndInterrupt(page: Page): Promise<void> {
  let uploadCalls = 0;
  const matchImage = (url: URL): boolean =>
    decodeURIComponent(url.pathname) === "/api/agents/m1:t1/images";
  await page.route(matchImage, async (route) => {
    uploadCalls += 1;
    if (uploadCalls === 1) {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          defined: true,
          status: 503,
          code: "TERMINAL_NOT_READY",
          message: "TERMINAL_NOT_READY",
          data: { params: { agentId: "m1:t1" }, retryable: true, aiHint: "retry_with_backoff" },
        }),
      });
      return;
    }
    await route.continue();
  });

  await page.getByTestId("composer-textarea").fill("Hello live agent");
  await page.getByTestId("composer-image-input").setInputFiles({
    name: "preview.png",
    mimeType: "image/png",
    buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  });
  await page.getByTestId("composer-image-retry-img-1").waitFor({ state: "visible" });
  expect(await page.getByTestId("composer-send-button").isDisabled()).toBe(true);

  await page.getByTestId("composer-image-retry-img-1").click();
  await page.getByText("preview.png").waitFor({ state: "visible" });
  expect(await page.getByTestId("composer-send-button").isDisabled()).toBe(false);
  await page.unroute(matchImage);

  await page.getByTestId("composer-send-button").click();
  await page.getByText("已读").waitFor({ state: "visible" });

  await page.getByTestId("composer-textarea").fill("Queued follow-up");
  await page.getByTestId("composer-send-button").click();
  await page.getByText("排队中").waitFor({ state: "visible" });

  await page.getByTestId("stop-agent-button").click();
  await page.getByTestId("stop-confirm-dialog").waitFor({ state: "visible" });
  await page.getByTestId("stop-confirm-button").click();
  await page.getByTestId("stop-outcome").waitFor({ state: "visible" });
}

async function openSeg3MobileDrawer(page: Page): Promise<Locator> {
  const trigger = page.getByTestId("mobile-drawer-trigger");
  await trigger.waitFor({ state: "visible" });
  await trigger.click();
  const drawer = page.getByTestId("mobile-drawer-content");
  await drawer.getByTestId("project-list").waitFor({ state: "visible" });
  return drawer;
}

async function verifyLocksAndMobileFlows(page: Page): Promise<void> {
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.getByTestId("file-diff-view").isVisible()).toBe(true);
  expect(await readHtmlOverflow(page)).toBeLessThanOrEqual(1);
  await page.getByTestId("composer-textarea").fill("Mobile follow-up");
  await page.getByTestId("composer-send-button").click();
  await page.getByText("Mobile follow-up").waitFor({ state: "visible" });
  expect(await readHtmlOverflow(page)).toBeLessThanOrEqual(1);

  let drawer = await openSeg3MobileDrawer(page);
  expect(await readHtmlOverflow(page)).toBeLessThanOrEqual(1);
  const mobileToggle = drawer.locator('[data-testid^="plain-terminals-toggle-"]').first();
  if ((await mobileToggle.getAttribute("aria-expanded")) === "false") await mobileToggle.click();
  await drawer.getByRole("button", { name: "查看终端 dev-shell 的画面" }).click();
  await page.getByTestId("terminal-live-screen").filter({ hasText: "PLAIN_TERMINAL_SCREEN_OK" }).waitFor({ state: "visible" });
  expect(await readHtmlOverflow(page)).toBeLessThanOrEqual(1);

  drawer = await openSeg3MobileDrawer(page);
  await drawer.getByTestId("agent-open-m1:t2").click();
  await page.getByTestId("approval-dock").waitFor({ state: "visible" });
  expect(await page.getByTestId("approval-dock").textContent()).toContain("不是用 orca run 起的，请回终端答");
  expect(await readHtmlOverflow(page)).toBeLessThanOrEqual(1);

  drawer = await openSeg3MobileDrawer(page);
  await drawer.getByTestId("agent-open-m1:t3").click();
  await page.getByTestId("composer-lock-banner").waitFor({ state: "visible" });
  expect(await page.getByTestId("composer-lock-banner").textContent()).toContain("未知");

  drawer = await openSeg3MobileDrawer(page);
  await drawer.getByTestId("locale-toggle").click();
  await drawer.getByTestId("waiting-count").filter({ hasText: "1 waiting" }).waitFor({ state: "visible" });
  await drawer.locator('[aria-label*="Waiting · Approval"]').first().waitFor({ state: "attached" });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

it("verifies Segment 3 chat, SSE reconnect, upload retry, diff, scroll anchoring, plain terminals, and mobile flows", async () => {
  const rootDir = makeTempDir("orca-board-seg3-e2e-");
  const distDir = join(rootDir, "board-dist");
  const fixture = createSeg3E2eFixture(rootDir);
  await viteBuild({
    root: BOARD_DIR,
    logLevel: "silent",
    build: { outDir: distDir, emptyOutDir: true },
  });

  const server = await bootWithBoardClock((now) => startServer({
    boardDistDir: distDir, now,
    configOptions: {
      env: {
        ORCA_HOME: fixture.orcaHome,
        ORCA_PORT: "0",
        ORCA_HC_BIN: fixture.fakeHcBin,
        HC_SESSION: "isolated-board-seg3-e2e-82",
        XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"),
        XDG_DATA_HOME: join(rootDir, "xdg-data"),
      },
    },
    sessionLocator: fixture.sessionLocator,
  }));

  let browser: Browser | null = null;
  try {
    const code = await mintBoardPairingCode(server);
    const executablePath = resolveBoardBrowserExecutable({
      bundledExecutablePath: chromium.executablePath(),
    });
    browser = await chromium.launch({ executablePath, headless: true, args: [...CHROMIUM_LAUNCH_ARGS] });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "zh-CN" });
    const page = await context.newPage();
    await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(code)}`);
    await page.getByTestId("sidebar-project-list").waitFor({ state: "visible" });
    expect(page.url()).toBe(`${server.baseUrl}/`);

    await verifyPlainTerminalFlow(page);
    await verifySseReconnectAndChatBlocks(page, fixture.convFile);
    await verifyDiffTruncationAndScrollPreservation(page);
    await verifySendImageRetryDeliveryAndInterrupt(page);
    await verifyLocksAndMobileFlows(page);
  } finally {
    if (browser !== null) await browser.close();
    await server.stop();
  }
});
