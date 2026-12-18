import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { chromium, type Browser, type Page, type Route } from "playwright-core";
import { build as viteBuild } from "vite";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { CHROMIUM_LAUNCH_ARGS, bootWithBoardClock, expandCollapsedProjects, resolveBoardBrowserExecutable } from "./board-browser-test-fixture.ts";
import { mintBoardLoginCode } from "./board-composer-review-test-fixture.ts";
import { createSeg3E2eFixture } from "./board-seg3-test-fixture.ts";
import { startServer } from "./index.ts";

const BOARD_DIR = resolve(import.meta.dirname, "../../board");
const tempDirs: string[] = [];
let sharedDistDir = "";
let sharedBrowser: Browser | null = null;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface InterruptGate {
  markHit: () => void;
  waitHit: () => Promise<void>;
  waitRelease: () => Promise<void>;
  release: () => void;
}

function makeGate(): InterruptGate {
  let markHit = (): void => undefined;
  let release = (): void => undefined;
  const hitPromise = new Promise<void>((r) => { markHit = r; });
  const releasePromise = new Promise<void>((r) => { release = r; });
  return { markHit, waitHit: () => hitPromise, waitRelease: () => releasePromise, release };
}

async function runWithBoard(
  prefix: string,
  sessionName: string,
  fn: (page: Page) => Promise<void>,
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
  const context = await sharedBrowser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
  const page = await context.newPage();
  try {
    await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintBoardLoginCode(server))}`);
    await expandCollapsedProjects(page);
    await page.getByTestId("sidebar-project-list").getByTestId("agent-open-m1:t1").click();
    await page.getByText("History message #55").waitFor({ state: "visible" });
    await fn(page);
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await context.close();
    await server.stop();
  }
}

async function activeTestId(page: Page): Promise<string | null> {
  return z.string().nullable().parse(
    await page.evaluate("document.activeElement?.getAttribute('data-testid') ?? null"),
  );
}

async function fulfillInterruptError(route: Route): Promise<void> {
  await route.fulfill({
    status: 409,
    contentType: "application/json",
    body: JSON.stringify({
      defined: true, status: 409, code: "AGENT_NOT_RUNNING", message: "AGENT_NOT_RUNNING",
      data: { params: { agentId: "m1:t1" }, retryable: false, aiHint: "agent_not_running" },
    }),
  });
}

async function installSessionMockRoutes(page: Page): Promise<void> {
  const SnapshotSchema = z.record(z.string(), z.unknown());
  let cachedSnapshot: z.infer<typeof SnapshotSchema> | null = null;
  await page.route((url) => decodeURIComponent(url.pathname) === "/api/agents/m1:t1/conversation", async (route) => {
    const sid = new URL(route.request().url()).searchParams.get("sessionId");
    if (sid === "sess-prev-1" && cachedSnapshot !== null) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ...cachedSnapshot, sessionId: "sess-prev-1", blocks: [] }),
      });
      return;
    }
    const resp = await route.fetch();
    const json = parseJson(await resp.text(), SnapshotSchema);
    cachedSnapshot = json;
    await route.fulfill({ status: resp.status(), headers: resp.headers(), body: JSON.stringify(json) });
  });
  await page.route((url) => decodeURIComponent(url.pathname) === "/api/agents/m1:t1/conversation/sessions", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      agentId: "m1:t1",
      serverTime: "2026-12-10T10:00:00.000Z",
      currentSessionId: "sess-seg3-1",
      sessions: [
        { sessionId: "sess-prev-1", order: 1, startedAt: "2026-12-10T09:00:00.000Z", lastActivityAt: "2026-12-10T09:10:00.000Z", title: "Prev run", isCurrent: false },
        { sessionId: "sess-seg3-1", order: 2, startedAt: "2026-12-10T09:30:00.000Z", lastActivityAt: "2026-12-10T10:00:00.000Z", title: "Current run", isCurrent: true },
      ],
    }),
  }));
}

beforeAll(async () => {
  sharedDistDir = mkdtempSync(join(tmpdir(), "orca-board-interrupt-review-dist-"));
  await viteBuild({ root: BOARD_DIR, logLevel: "silent", build: { outDir: sharedDistDir, emptyOutDir: true } });
  sharedBrowser = await chromium.launch({
    executablePath: resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() }),
    headless: true,
    args: [...CHROMIUM_LAUNCH_ARGS],
  });
});

afterAll(async () => {
  if (sharedBrowser !== null) await sharedBrowser.close();
  if (sharedDistDir !== "") rmSync(sharedDistDir, { recursive: true, force: true });
});

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

it("审查复现 6-1：叫停成功或失败时若焦点已在发话框则不抢走焦点；只有焦点仍在浮层内才回叫停按钮", async () => {
  let focusOnSuccess: string | null = null;
  let focusOnError: string | null = null;
  let focusAfterInsideConfirm: string | null = null;

  await runWithBoard("orca-board-focus-", "isolated-focus", async (page) => {
    let mode: "gated-pass" | "gated-fail" | "direct-pass" = "gated-pass";
    let gate = makeGate();
    await page.route((url) => decodeURIComponent(url.pathname) === "/api/agents/m1:t1/interrupt", async (route) => {
      if (mode === "direct-pass") {
        await route.continue();
        return;
      }
      gate.markHit();
      await gate.waitRelease();
      if (mode === "gated-fail") await fulfillInterruptError(route);
      else await route.continue();
    });

    await page.getByTestId("stop-agent-button").click();
    await page.getByTestId("stop-confirm-button").click();
    await gate.waitHit();
    await page.getByTestId("composer-textarea").click();
    gate.release();
    await page.getByTestId("stop-outcome").waitFor({ state: "visible" });
    focusOnSuccess = await activeTestId(page);

    mode = "gated-fail";
    gate = makeGate();
    await page.getByTestId("stop-agent-button").click();
    await page.getByTestId("stop-confirm-button").click();
    await gate.waitHit();
    await page.getByTestId("composer-textarea").click();
    gate.release();
    await page.getByTestId("stop-error").waitFor({ state: "visible" });
    focusOnError = await activeTestId(page);

    mode = "direct-pass";
    await page.getByTestId("stop-agent-button").click();
    await page.getByTestId("stop-confirm-button").click();
    await page.getByTestId("stop-outcome").waitFor({ state: "visible" });
    focusAfterInsideConfirm = await activeTestId(page);
  });

  expect(focusOnSuccess, "叫停成功不应从发话框抢焦点").toBe("composer-textarea");
  expect(focusOnError, "叫停失败不应从发话框抢焦点").toBe("composer-textarea");
  expect(focusAfterInsideConfirm, "焦点未离开浮层时确认后回到叫停按钮").toBe("stop-agent-button");
});

it("审查复现 6-2：叫停结果与报错浮层在焦点离开、点别处、切会话时都收起（报错也不留在页面上挡住回到当前会话）", async () => {
  await runWithBoard("orca-board-dismiss-", "isolated-dismiss", async (page) => {
    await installSessionMockRoutes(page);
    let failInterrupt = false;
    await page.route((url) => decodeURIComponent(url.pathname) === "/api/agents/m1:t1/interrupt", async (route) => {
      if (failInterrupt) await fulfillInterruptError(route);
      else await route.continue();
    });

    await page.getByTestId("stop-agent-button").click();
    await page.getByTestId("stop-confirm-button").click();
    await page.getByTestId("stop-outcome").waitFor({ state: "visible" });
    await page.evaluate('document.querySelector(\'[data-testid="composer-textarea"]\').focus()');
    await expect.poll(() => page.getByTestId("stop-outcome").isVisible(), { message: "焦点离开后叫停结果收起", timeout: 2_000 }).toBe(false);

    await page.getByTestId("stop-agent-button").click();
    await page.getByTestId("stop-confirm-button").click();
    await page.getByTestId("stop-outcome").waitFor({ state: "visible" });
    await page.getByTestId("conversation-scroll").click();
    await expect.poll(() => page.getByTestId("stop-outcome").isVisible(), { message: "点页面别处后叫停结果收起", timeout: 2_000 }).toBe(false);

    failInterrupt = true;
    await page.getByTestId("stop-agent-button").click();
    await page.getByTestId("stop-confirm-button").click();
    await page.getByTestId("stop-error").waitFor({ state: "visible" });
    await page.evaluate('document.querySelector(\'[data-testid="composer-textarea"]\').focus()');
    await expect.poll(() => page.getByTestId("stop-error").isVisible(), { message: "焦点离开后叫停报错收起", timeout: 2_000 }).toBe(false);

    await page.getByTestId("stop-agent-button").click();
    await page.getByTestId("stop-confirm-button").click();
    await page.getByTestId("stop-error").waitFor({ state: "visible" });
    await page.getByTestId("conversation-scroll").click();
    await expect.poll(() => page.getByTestId("stop-error").isVisible(), { message: "点页面别处后叫停报错收起", timeout: 2_000 }).toBe(false);

    await page.getByTestId("stop-agent-button").click();
    await page.getByTestId("stop-confirm-button").click();
    await page.getByTestId("stop-error").waitFor({ state: "visible" });
    await page.getByTestId("conversation-menu-trigger").click();
    await page.getByTestId("conversation-menu-sessions").click();
    await page.getByTestId("session-item-sess-prev-1").click();
    await page.getByTestId("back-to-current-session-button").waitFor({ state: "visible" });
    await expect.poll(() => page.getByTestId("stop-error").isVisible(), { message: "切到历史会话后叫停报错收起且不遮挡", timeout: 2_000 }).toBe(false);
    expect(await page.getByTestId("stop-agent-button").count(), "只读历史会话不渲染叫停按钮").toBe(0);
    await page.evaluate('document.querySelector(\'[data-testid="back-to-current-session-button"]\').focus()');
    await page.keyboard.press("Enter");
    await page.getByTestId("back-to-current-session-button").waitFor({ state: "hidden" });
    await page.getByText("History message #55").waitFor({ state: "visible" });
    expect(await page.getByTestId("stop-error").isVisible(), "切回当前会话后已消掉的报错不会重现").toBe(false);
  });
});

it("审查复现 7-1：叫停请求挂起时切会话再切回，不重挂载控件（只发 1 次叫停、仍在进行中、失败后报错可见）", async () => {
  let interruptCount = 0;
  let prevLockBannerVisible = false;
  let prevStopButtonCount = -1;
  let currentPendingDisabled = false;
  let errorVisibleAfterSwitch = false;

  await runWithBoard("orca-board-pending-switch-", "isolated-pending-switch", async (page) => {
    await installSessionMockRoutes(page);
    const gate = makeGate();
    await page.route((url) => decodeURIComponent(url.pathname) === "/api/agents/m1:t1/interrupt", async (route) => {
      interruptCount += 1;
      gate.markHit();
      await gate.waitRelease();
      await fulfillInterruptError(route);
    });

    await page.getByTestId("stop-agent-button").click();
    await page.getByTestId("stop-confirm-button").click();
    await gate.waitHit();

    await page.getByTestId("conversation-menu-trigger").click();
    await page.getByTestId("conversation-menu-sessions").click();
    await page.getByTestId("session-item-sess-prev-1").click();
    await page.getByTestId("back-to-current-session-button").waitFor({ state: "visible" });
    await page.getByTestId("composer-lock-banner").waitFor({ state: "visible" });
    prevLockBannerVisible = await page.getByTestId("composer-lock-banner").isVisible();
    prevStopButtonCount = await page.getByTestId("stop-agent-button").count();

    await page.getByTestId("back-to-current-session-button").click();
    await page.getByText("History message #55").waitFor({ state: "visible" });
    const pendingBtnBack = page.getByTestId("stop-agent-button");
    await pendingBtnBack.waitFor({ state: "visible" });
    currentPendingDisabled = await pendingBtnBack.isDisabled();
    expect(await pendingBtnBack.textContent()).toContain("叫停中");

    gate.release();
    await page.getByTestId("stop-error").waitFor({ state: "visible", timeout: 2_000 });
    errorVisibleAfterSwitch = await page.getByTestId("stop-error").isVisible();
  });

  expect(interruptCount, "整个过程只发 1 次叫停").toBe(1);
  expect(prevLockBannerVisible, "切到只读历史会话后显示底部锁定说明").toBe(true);
  expect(prevStopButtonCount, "切到只读历史会话后不渲染叫停按钮").toBe(0);
  expect(currentPendingDisabled, "切回当前会话后叫停键恢复显示且仍处于禁用进行中").toBe(true);
  expect(errorVisibleAfterSwitch, "切会话回来后第一次叫停失败的报错仍可见").toBe(true);
});
