import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Locator, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  bootWithBoardClock, expandCollapsedProjects, getSharedBoardBrowser, mintBoardPairingCode,
  resolvePrebuiltBoardDist, withBoardBrowserContext, type ResolvedBoardDist,
} from "./board-browser-test-fixture.ts";
import { createSeg3E2eFixture, type Seg3FixturePaths } from "./board-seg3-test-fixture.ts";
import { createPhaseTimer, type PhaseTimer } from "./board-seg5-timing-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";
import { switchBoardLocale } from "./testing/board-open-page-test-fixture.ts";

const tempDirs: string[] = [];
let prebuiltDist: ResolvedBoardDist | null = null;
let activeTimer: PhaseTimer | null = null;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function readHtmlOverflow(page: Page): Promise<number> {
  return z.number().parse(
    await page.locator("html").evaluate((rawEl: unknown) => (
      typeof rawEl === "object" && rawEl !== null && "scrollWidth" in rawEl && "clientWidth" in rawEl
        ? Number(rawEl.scrollWidth) - Number(rawEl.clientWidth) : 9999
    )),
  );
}

const SymbolAlignSchema = z.object({ symPipeRight: z.number(), ascPipeRight: z.number(), symOverflow: z.string() });
const ScrollMetricsSchema = z.object({ scrollHeight: z.number(), scrollTop: z.number() });

async function readConversationScrollMetrics(page: Page, setTop?: number): Promise<z.infer<typeof ScrollMetricsSchema>> {
  return ScrollMetricsSchema.parse(
    await page.getByTestId("conversation-scroll").evaluate((rawEl: unknown, top: number | undefined) => {
      if (typeof rawEl === "object" && rawEl !== null && "scrollTop" in rawEl && "scrollHeight" in rawEl) {
        if (top !== undefined) Object.assign(rawEl, { scrollTop: top });
        return { scrollHeight: Number(rawEl.scrollHeight), scrollTop: Number(rawEl.scrollTop) };
      }
      return { scrollHeight: 0, scrollTop: 0 };
    }, setTop),
  );
}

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
  await expandCollapsedProjects(sidebar);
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

async function openLiveAgentConversation(page: Page): Promise<void> {
  const sidebar = page.getByTestId("sidebar-project-list");
  await expandCollapsedProjects(sidebar);
  await sidebar.getByTestId("agent-open-m1:t1").click();
  await page.getByText("Ready for review").waitFor({ state: "visible" });
}

async function verifySseReconnectAndChatBlocks(page: Page, convFile: string): Promise<number> {
  let sseAttempts = 0;
  const matchSse = (url: URL): boolean => decodeURIComponent(url.pathname) === "/api/agents/m1:t1/conversation/events";
  await page.route(matchSse, async (route) => {
    sseAttempts += 1;
    if (sseAttempts === 1) {
      await route.fulfill({ status: 200, contentType: "text/event-stream", body: "" });
      return;
    }
    if (sseAttempts === 2) {
      appendFileSync(convFile, `${JSON.stringify({
        type: "assistant", timestamp: "2026-12-07T10:01:06.000Z",
        message: { content: [{ type: "text", text: "RECONNECT_MISSED_MSG" }] },
      })}\n`, "utf8");
    }
    await route.continue();
  });

  await page.getByTestId("sidebar-project-list").getByTestId("agent-open-m1:t1").click();
  await page.getByText("Ready for review").waitFor({ state: "visible" });
  await page.getByText("RECONNECT_MISSED_MSG").waitFor({ state: "visible" });

  appendFileSync(convFile, `${JSON.stringify({
    type: "assistant", timestamp: "2026-12-07T10:01:07.000Z",
    message: { content: [{ type: "text", text: "LIVE_AFTER_RECONNECT_MSG" }] },
  })}\n`, "utf8");
  await page.getByText("LIVE_AFTER_RECONNECT_MSG").waitFor({ state: "visible" });
  await page.unroute(matchSse);
  return sseAttempts;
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

  await page.getByTestId("load-older-button").waitFor({ state: "attached" });
  // Scroll within AUTO_LOAD_OLDER_THRESHOLD_PX (80px) so the native scroll listener triggers older-page loading
  // while keeping a non-zero anchor, instead of click() calling scrollIntoViewIfNeeded() and racing auto-load.
  const scrollMetricsBefore = await readConversationScrollMetrics(page, 40);
  expect(scrollMetricsBefore.scrollTop).toBe(40);
  await page.getByText("History message #1", { exact: true }).waitFor({ state: "visible" });
  await page.getByTestId("load-older-button").waitFor({ state: "detached" });
  const scrollMetricsAfter = await readConversationScrollMetrics(page);
  expect(scrollMetricsAfter.scrollHeight).toBeGreaterThan(scrollMetricsBefore.scrollHeight);
  expect(scrollMetricsAfter.scrollTop).toBeGreaterThan(scrollMetricsBefore.scrollTop);
}

async function verifySendImageRetryDeliveryAndInterrupt(page: Page): Promise<void> {
  let uploadCalls = 0;
  const matchImage = (url: URL): boolean => decodeURIComponent(url.pathname) === "/api/agents/m1:t1/images";
  await page.route(matchImage, async (route) => {
    uploadCalls += 1;
    if (uploadCalls === 1) {
      await route.fulfill({
        status: 503, contentType: "application/json",
        body: JSON.stringify({
          defined: true, status: 503, code: "TERMINAL_NOT_READY", message: "TERMINAL_NOT_READY",
          data: { params: { agentId: "m1:t1" }, retryable: true, aiHint: "retry_with_backoff" },
        }),
      });
      return;
    }
    await route.continue();
  });

  await page.getByTestId("composer-textarea").fill("Hello live agent");
  await page.getByTestId("composer-image-input").setInputFiles({
    name: "preview.png", mimeType: "image/png",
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
  await switchBoardLocale(page);
  await drawer.getByTestId("waiting-count").filter({ hasText: "1 waiting" }).waitFor({ state: "visible" });
  await drawer.locator('[aria-label*="Waiting · Approval"]').first().waitFor({ state: "attached" });
}

async function runSeg3BoardSession(
  label: string,
  extraPhases: readonly string[],
  runBody: (ctx: { readonly page: Page; readonly fixture: Seg3FixturePaths; readonly timer: PhaseTimer }) => Promise<void>,
): Promise<void> {
  if (prebuiltDist === null) throw new Error("prebuilt board dist not initialized");
  const distDir = prebuiltDist.distDir;
  const timer = createPhaseTimer({
    label,
    expectedPhases: ["startServer", "mintPairingCode", "newPage", "pairAndSidebar", ...extraPhases, "cleanup"],
  });
  activeTimer = timer;
  const rootDir = makeTempDir("orca-board-seg3-e2e-");
  const fixture = createSeg3E2eFixture(rootDir);
  let server: RunningServer | null = null;
  let bodySucceeded = false;
  try {
    const runningServer = await timer.run("startServer", () => bootWithBoardClock((now) => startServer({
      boardDistDir: distDir, now,
      configOptions: {
        env: {
          ORCA_HOME: fixture.orcaHome, ORCA_PORT: "0", ORCA_HC_BIN: fixture.fakeHcBin,
          HC_SESSION: "isolated-board-seg3-e2e-82",
          XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
        },
      },
      sessionLocator: fixture.sessionLocator,
    })));
    server = runningServer;
    const code = await timer.run("mintPairingCode", () => mintBoardPairingCode(runningServer));
    await withBoardBrowserContext({ viewport: { width: 1280, height: 800 }, locale: "zh-CN" }, async (context) => {
      const page = await timer.run("newPage", () => context.newPage());
      await timer.run("pairAndSidebar", async () => {
        await page.goto(`${runningServer.baseUrl}/#code=${encodeURIComponent(code)}`);
        await page.getByTestId("sidebar-project-list").waitFor({ state: "visible" });
        expect(page.url()).toBe(`${runningServer.baseUrl}/`);
      });
      await runBody({ page, fixture, timer });
    });
    bodySucceeded = true;
  } finally {
    await timer.run("cleanup", async () => { if (server !== null) await server.stop(); });
    if (bodySucceeded) timer.complete();
    else timer.reportIfIncomplete("finally");
  }
}

beforeAll(async () => {
  prebuiltDist = await resolvePrebuiltBoardDist();
  await getSharedBoardBrowser();
});

afterAll(async () => {
  if (prebuiltDist !== null) {
    await prebuiltDist.cleanup();
    prebuiltDist = null;
  }
});

afterEach(() => {
  activeTimer?.reportIfIncomplete("afterEach");
  activeTimer = null;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

it("verifies Segment 3 plain terminals, SSE reconnect, diff truncation, and scroll anchoring", async () => {
  await runSeg3BoardSession("board-seg3-chat-timing", ["plainTerminal", "sseReconnectAndChat", "diffAndScrollAnchoring"], async ({ page, fixture, timer }) => {
    await timer.run("plainTerminal", () => verifyPlainTerminalFlow(page));
    const sseAttempts = await timer.run("sseReconnectAndChat", () => verifySseReconnectAndChatBlocks(page, fixture.convFile));
    expect(sseAttempts).toBeGreaterThanOrEqual(2);
    await timer.run("diffAndScrollAnchoring", () => verifyDiffTruncationAndScrollPreservation(page));
  });
});

it("verifies Segment 3 image upload retry, message delivery states, and agent interrupt", async () => {
  await runSeg3BoardSession("board-seg3-composer-timing", ["openConversation", "uploadRetrySendAndInterrupt"], async ({ page, timer }) => {
    await timer.run("openConversation", () => openLiveAgentConversation(page));
    await timer.run("uploadRetrySendAndInterrupt", () => verifySendImageRetryDeliveryAndInterrupt(page));
    expect(await page.getByTestId("stop-outcome").isVisible()).toBe(true);
  });
});

it("verifies Segment 3 mobile layout overflow, drawer navigation, composer locks, and locale switch", async () => {
  await runSeg3BoardSession("board-seg3-mobile-timing", ["openConversationAndDiff", "locksAndMobileFlows"], async ({ page, timer }) => {
    await timer.run("openConversationAndDiff", async () => {
      await openLiveAgentConversation(page);
      await page.locator('[data-testid^="tool-toggle-"]').first().click();
      await page.getByTestId("file-diff-view").waitFor({ state: "visible" });
    });
    await timer.run("locksAndMobileFlows", () => verifyLocksAndMobileFlows(page));
    expect(await readHtmlOverflow(page)).toBeLessThanOrEqual(1);
  });
});
