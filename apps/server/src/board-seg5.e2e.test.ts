import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER } from "@orca-board/contract";
import { chromium, type Browser, type Page } from "playwright-core";
import { build as viteBuild } from "vite";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { CHROMIUM_LAUNCH_ARGS, bootWithBoardClock, expandCollapsedProjects, mintBoardPairingCode, resolveBoardBrowserExecutable } from "./board-browser-test-fixture.ts";
import { startSseDropProxy, withQuestionsListGate, type SseDropProxy } from "./board-seg5-sse-proxy.ts";
import { SEG5_PHASES, createPhaseTimer, type PhaseTimer } from "./board-seg5-timing-test-fixture.ts";
import {
  SEG5_XSS_COMMAND,
  cancelSeg5Question,
  createSeg5BrowserFixture,
  issueSeg5HookToken,
  registerSeg5Question,
  waitSeg5QuestionOnce,
} from "./board-seg5-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";
import { switchBoardLocale } from "./testing/board-open-page-test-fixture.ts";
import { waitPastDockCardSwapGuard } from "./testing/dock-card-swap-guard-test-fixture.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const BOARD_DIR = resolve(REPO_ROOT, "apps/board");
const tempDirs: string[] = [];
let sharedDistDir = "";
let sharedBrowser: Browser | null = null;
let activeTimer: PhaseTimer | null = null;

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

async function verifyDoubleClickAndXssAndDeviceAuth(
  page: Page,
  server: RunningServer,
  hookToken: string,
  approvalId: string,
): Promise<void> {
  const cliAttempt = await fetch(`${server.baseUrl}/api/questions/${encodeURIComponent(approvalId)}/answer`, {
    method: "POST",
    headers: {
      [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
      authorization: `Bearer ${server.ownerToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ answer: { kind: "approval", decision: "allow" } }),
  });
  expect(cliAttempt.status).toBe(403);

  const dock = page.getByTestId(`approval-dock-${approvalId}`);
  await dock.waitFor({ state: "visible" });
  expect(await dock.getByTestId("question-command-text").textContent()).toBe(SEG5_XSS_COMMAND);
  const xssTriggered = await page.evaluate(() => Boolean(Reflect.get(globalThis, "__seg5Xss")));
  expect(xssTriggered).toBe(false);
  expect(await page.getByText(/全部批准|Approve all/iu).count()).toBe(0);

  let answerPostCount = 0;
  const routeGate = Promise.withResolvers<undefined>();
  const matchAnswer = (url: URL): boolean =>
    decodeURIComponent(url.pathname) === `/api/questions/${approvalId}/answer`;
  await page.route(matchAnswer, async (route) => {
    answerPostCount += 1;
    await routeGate.promise;
    await route.continue();
  });

  const waitPromise = waitSeg5QuestionOnce(server, hookToken, approvalId);
  const suggestionBtn = page.getByTestId(`question-allow-suggestion-${approvalId}-0`);
  await suggestionBtn.click();
  await suggestionBtn.click({ force: true });
  expect(await suggestionBtn.isDisabled()).toBe(true);
  routeGate.resolve(undefined);

  const waitRes = await waitPromise;
  expect(waitRes.status).toBe("answered");
  expect(answerPostCount).toBe(1);
  await page.unroute(matchAnswer);
  await dock.waitFor({ state: "detached" });
}

async function verifyWithdrawnQuestionOnSubmit(
  page: Page,
  proxy: SseDropProxy,
  server: RunningServer,
  hookToken: string,
  withdrawnId: string,
): Promise<void> {
  const dock = page.getByTestId(`approval-dock-${withdrawnId}`);
  await dock.waitFor({ state: "visible" });
  await waitPastDockCardSwapGuard(page);
  await withQuestionsListGate(proxy, async (releaseGate) => {
    await cancelSeg5Question(server, hookToken, withdrawnId);
    await page.getByTestId(`question-allow-once-${withdrawnId}`).click();
    releaseGate();
    await page.getByTestId("questions-feedback-banner").filter({ hasText: "已被撤回" }).waitFor({ state: "visible" });
    await dock.waitFor({ state: "detached" });
  });
}

async function pickSeg5AgentInMobileDrawer(page: Page, agentId: string): Promise<void> {
  const trigger = page.getByTestId("mobile-drawer-trigger");
  await trigger.waitFor({ state: "visible" });
  await trigger.click();
  const drawer = page.getByTestId("mobile-drawer-content");
  await drawer.waitFor({ state: "visible" });
  await expandCollapsedProjects(drawer);
  await drawer.getByTestId(`agent-open-${agentId}`).click();
}

function readAgentMachineDisplayName(server: RunningServer, agentId: string): string {
  const snapshot = server.boardService.listAgents({ kind: "owner" });
  for (const project of snapshot.projects) {
    const found = project.agents.find((agent) => agent.id === agentId);
    if (found !== undefined) return found.machineLabel ?? found.machineCode;
  }
  throw new Error(`agent not found in boardService: ${agentId}`);
}

async function verifyMobileAskUserAndReadOnlyInConversations(
  page: Page, server: RunningServer, hookToken: string, askId: string,
): Promise<void> {
  await page.setViewportSize({ width: 390, height: 844 });
  const askDock = page.getByTestId(`ask-user-dock-${askId}`);
  await askDock.waitFor({ state: "visible" });
  const swappedAtMs = await page.evaluate(() => performance.now());
  expect(await readHtmlOverflow(page)).toBeLessThanOrEqual(1);
  await waitPastDockCardSwapGuard(page, swappedAtMs);
  const askWait = waitSeg5QuestionOnce(server, hookToken, askId);
  const nextBtn = page.getByTestId(`question-next-ask-${askId}`);
  expect(await nextBtn.isDisabled()).toBe(true);
  await page.getByTestId(`ask-option-${askId}-0-0`).click();
  expect(await nextBtn.isDisabled()).toBe(false);
  await nextBtn.click();
  const submitBtn = page.getByTestId(`question-submit-ask-${askId}`);
  expect(await submitBtn.isDisabled()).toBe(true);
  await page.getByTestId(`ask-option-${askId}-1-1`).click();
  await page.getByTestId(`ask-freetext-${askId}-1`).fill("PRIVATE_DRAFT_TOKEN_90");
  expect(await submitBtn.isDisabled()).toBe(false);
  await submitBtn.click();
  expect((await askWait).status).toBe("answered");
  await askDock.waitFor({ state: "detached" });

  await pickSeg5AgentInMobileDrawer(page, "m1:t2");
  const obsDock = page.getByTestId("approval-dock-q:obs_m1_t2");
  await obsDock.waitFor({ state: "visible" });
  expect(await obsDock.getByTestId("question-fallback-screen").textContent()).toBe("MANUAL_AGY_PROMPT\nAllow?");
  expect(await obsDock.getByText("请在终端批准或拒绝").count()).toBe(1);
  expect(await readHtmlOverflow(page)).toBeLessThanOrEqual(1);

  await pickSeg5AgentInMobileDrawer(page, "m1:t3");
  const loginBanner = page.getByTestId("composer-lock-banner");
  await loginBanner.waitFor({ state: "visible" });
  expect(await page.locator('[data-testid^="question-card-"]').count()).toBe(0);
  expect(await page.getByTestId("composer-textarea").count()).toBe(0);
  const localMachine = readAgentMachineDisplayName(server, "m1:t3");
  expect(await loginBanner.textContent()).toContain(`请在 ${localMachine} 的终端登录`);
  expect(await loginBanner.getByRole("button", { name: "看终端画面" }).isVisible()).toBe(true);
  expect(await loginBanner.getByTestId("question-fallback-screen").count()).toBe(0);
  expect(await readHtmlOverflow(page)).toBeLessThanOrEqual(1);

  await pickSeg5AgentInMobileDrawer(page, "m1:t1");
  await page.getByTestId("approval-dock").waitFor({ state: "visible" });
  expect(await page.getByTestId("composer-go-questions-button").count()).toBe(0);
}

async function verifyReconnectSyncAndPrivacy(
  page: Page,
  proxy: SseDropProxy,
  server: RunningServer,
  hookToken: string,
): Promise<void> {
  const beforeId = await registerSeg5Question(server, hookToken, {
    source: "hook",
    kind: "approval",
    approval: { toolName: "Bash", summary: "Before drop", command: "echo BEFORE_DROP", inputPreview: null, suggestions: [] },
  });
  await page.getByTestId(`approval-dock-${beforeId}`).waitFor({ state: "visible" });

  const dropGate = proxy.dropActiveSseAndGateNextReconnect();
  await page.getByTestId("offline-notice").waitFor({ state: "visible" });
  const reconnectInfo = await dropGate.nextRequestReady;
  expect(reconnectInfo.afterSeq).not.toBeNull();
  expect(Number.parseInt(reconnectInfo.afterSeq ?? "0", 10)).toBeGreaterThanOrEqual(1);
  expect(reconnectInfo.lastEventId).toBe(reconnectInfo.afterSeq);

  await cancelSeg5Question(server, hookToken, beforeId);
  const afterId = await registerSeg5Question(server, hookToken, {
    source: "hook", kind: "approval",
    approval: { toolName: "Bash", summary: "After reconnect", command: "echo AFTER_RECONNECT", inputPreview: null, suggestions: [] },
  });
  expect(afterId.length).toBeGreaterThan(0);

  dropGate.release();
  await page.getByTestId("offline-notice").waitFor({ state: "hidden" });
  await page.getByText("echo AFTER_RECONNECT").waitFor({ state: "visible" });
  await page.getByTestId(`approval-dock-${beforeId}`).waitFor({ state: "detached" });

  const reconnectStreamText = proxy.getReconnectStreamText();
  expect(reconnectStreamText).not.toContain('"kind":"snapshot"');
  expect(reconnectStreamText).not.toContain('"kind":"questions_changed"');

  const storageState = await page.context().storageState();
  const storageDump = `${page.url()}\n${JSON.stringify(storageState.origins)}`;
  expect(storageDump).not.toContain("PRIVATE_DRAFT_TOKEN_90");
  expect(storageDump).not.toContain("__seg5Xss");
  expect(storageDump).not.toContain("AFTER_RECONNECT");

  await page.getByTestId("mobile-drawer-trigger").click();
  const drawer = page.getByTestId("mobile-drawer-content");
  await drawer.waitFor({ state: "visible" });
  await switchBoardLocale(page);
  await page.keyboard.press("Escape");
  await page.getByText("Allow once").waitFor({ state: "visible" });
}

async function seedInitialQuestions(server: RunningServer, hookToken: string) {
  const approvalId = await registerSeg5Question(server, hookToken, {
    source: "hook",
    kind: "approval",
    approval: {
      toolName: "Bash",
      summary: "Verify command safety",
      command: SEG5_XSS_COMMAND,
      inputPreview: null,
      suggestions: [{
        index: 0,
        label: "Bash(echo safe)",
        destination: "localSettings",
        payload: { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "echo safe" }], behavior: "allow", destination: "localSettings" },
      }],
    },
  });
  const withdrawnId = await registerSeg5Question(server, hookToken, {
    source: "hook",
    kind: "approval",
    approval: { toolName: "Write", summary: "Temp file", command: "touch tmp.txt", inputPreview: null, suggestions: [] },
  });
  const askId = await registerSeg5Question(server, hookToken, {
    source: "hook",
    kind: "ask_user",
    askUser: {
      items: [
        { question: "Pick mode?", multiSelect: false, allowFreeText: true, options: [{ label: "Fast", recommended: true }, { label: "Safe" }] },
        { question: "Pick OS?", multiSelect: true, allowFreeText: true, options: [{ label: "Linux" }, { label: "macOS" }] },
      ],
    },
  });
  return { approvalId, withdrawnId, askId };
}

beforeAll(async () => {
  sharedDistDir = mkdtempSync(join(tmpdir(), "orca-board-seg5-dist-"));
  await viteBuild({ root: BOARD_DIR, logLevel: "silent", build: { outDir: sharedDistDir, emptyOutDir: true } });
  const executablePath = resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() });
  sharedBrowser = await chromium.launch({ executablePath, headless: true, args: [...CHROMIUM_LAUNCH_ARGS] });
});

afterAll(async () => {
  const [browser, distDir] = [sharedBrowser, sharedDistDir];
  [sharedBrowser, sharedDistDir] = [null, ""];
  try { if (browser !== null) await browser.close(); }
  finally { if (distDir !== "") rmSync(distDir, { recursive: true, force: true }); }
});

afterEach(() => {
  activeTimer?.reportIfIncomplete("afterEach");
  activeTimer = null;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

it("verifies Segment 5 board desktop/mobile queue, XSS safety, double-click guard, withdrawn 409, reconnect sync, and memory-only privacy", async () => {
  if (sharedBrowser === null) throw new Error("shared browser not initialized");
  const timer = createPhaseTimer({ expectedPhases: SEG5_PHASES });
  activeTimer = timer;
  const rootDir = makeTempDir("orca-board-seg5-e2e-");
  const fixture = createSeg5BrowserFixture(rootDir);
  const env = {
    ORCA_HOME: fixture.orcaHome, ORCA_PORT: "0", ORCA_HC_BIN: fixture.fakeHcBin,
    HC_SESSION: "isolated-board-seg5-e2e-90",
    XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
  };
  const server = await timer.run("startServer", () => bootWithBoardClock((now) => startServer({
    boardDistDir: sharedDistDir, now, configOptions: { env },
  })));
  const proxy = await timer.run("startProxy", () => startSseDropProxy(server.baseUrl));
  const browser = sharedBrowser;
  const context = await timer.run("openContext", () => browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "zh-CN" }));
  let bodySucceeded = false;
  try {
    const hookToken = issueSeg5HookToken(server);
    const { approvalId, withdrawnId, askId } = await timer.run("seedQuestions", () => seedInitialQuestions(server, hookToken));
    const page = await timer.run("newPage", () => context.newPage());
    await timer.run("pair", async () => {
      const code = await mintBoardPairingCode(server);
      await page.goto(`${proxy.baseUrl}/#code=${encodeURIComponent(code)}`);
      await page.getByTestId("sidebar-project-list").waitFor({ state: "visible" });
      expect(page.url()).toBe(`${proxy.baseUrl}/`);
    });
    await timer.run("openConversation", async () => {
      await expandCollapsedProjects(page);
      await page.getByTestId("sidebar-project-list").getByTestId("agent-open-m1:t1").click();
      await page.getByTestId("conversation-view").waitFor({ state: "visible" });
    });
    await timer.run("seg1_doubleClickAndXss", async () => { await verifyDoubleClickAndXssAndDeviceAuth(page, server, hookToken, approvalId); });
    await timer.run("seg2_withdrawnQuestion", async () => { await verifyWithdrawnQuestionOnSubmit(page, proxy, server, hookToken, withdrawnId); });
    await timer.run("seg3_mobileAskUserReadOnly", async () => { await verifyMobileAskUserAndReadOnlyInConversations(page, server, hookToken, askId); });
    await timer.run("seg4_reconnectSyncPrivacy", async () => { await verifyReconnectSyncAndPrivacy(page, proxy, server, hookToken); });
    bodySucceeded = true;
  } finally {
    await timer.run("cleanup", async () => { await context.close(); await proxy.close(); await server.stop(); });
    if (bodySucceeded) timer.complete();
    else timer.reportIfIncomplete("finally");
  }
});
