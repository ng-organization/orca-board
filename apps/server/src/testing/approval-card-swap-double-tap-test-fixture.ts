import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_PREFIX, AgentIdSchema, LOCAL_MACHINE_CODE, QuestionIdSchema, parseJson } from "@orca-board/contract";
import type { Locator, Page, Request, Response } from "playwright-core";
import { vi } from "vitest";
import { z } from "zod";
import { mintBoardPairingCode, withBoardBrowserContext } from "../board-browser-test-fixture.ts";
import { settleFrames } from "../board-composer-test-fixture.ts";
import { PHONE, SAFE_BOTTOM_PX, isAnswerPost, press, type BoardDevice } from "../board-observed-question-keys-page-test-fixture.ts";
import { withObservedBoard, type FakeAiSpec, type ObservedBoard } from "../board-observed-question-keys-test-fixture.ts";
import { registerSeg5Question } from "../board-seg5-test-fixture.ts";
import { setU18SafeAndVisualViewport } from "../board-u18-inspect-test-fixture.ts";
import { deviceApi } from "../device-revoke-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { pullAllCards, type ClaudeCall, type HandStartedClaude } from "./stale-question-card-test-fixture.ts";

const SAFE_TOP_PX = 59;
const DESKTOP_VIEWPORT = { width: 1280, height: 800 } as const;
const SHELL_READY_SELECTOR = [
  '[data-testid="conversation-view"]',
  '[data-testid="project-list"]',
  '[data-testid="sidebar-project-list"]',
  '[data-testid="mobile-drawer-trigger"]',
].join(", ");
const OPEN_MOBILE_DRAWER_SELECTOR =
  '[data-testid="mobile-drawer-content"]:not([data-starting-style]):not([data-ending-style]):not([data-closed])';

export interface ScreenPoint {
  readonly x: number;
  readonly y: number;
}

export interface DoublePressAcrossSwapOutcome {
  readonly firstStatus: number;
  readonly point: ScreenPoint;
  readonly swappedAtMs: number;
  readonly freshCardPaintedAtMs: number;
  readonly secondPressedAtMs: number;
  readonly secondAnswerStatuses: readonly number[];
}

export interface QueuedHookCard {
  readonly id: string;
  readonly isPending: () => Promise<boolean>;
  readonly waitOutcome: () => Promise<unknown>;
}

/** Boots an isolated backend over fake herdr-core using a disposable fake home directory. */
export async function withSwapTestBoard(
  ais: readonly FakeAiSpec[],
  boardDistDir: string,
  run: (board: ObservedBoard) => Promise<void>,
): Promise<void> {
  const tempRoot = mkdtempSync(join(tmpdir(), "orca-card-swap-home-"));
  const fakeHome = join(tempRoot, "fake-owner-home");
  mkdirSync(fakeHome, { recursive: true });
  try {
    await withObservedBoard(ais, boardDistDir, run, { homeDir: fakeHome });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

/** Opens the board on phone (390x844 touch + iPhone safe areas) or desktop (1280x800 mouse) at `initialPath`. */
export async function withSwapBoardPage(
  server: RunningServer,
  device: BoardDevice,
  run: (page: Page) => Promise<void>,
  initialPath = "/",
): Promise<void> {
  const options = device === "phone"
    ? { viewport: PHONE, hasTouch: true, isMobile: true, deviceScaleFactor: 3, locale: "zh-CN" }
    : { viewport: DESKTOP_VIEWPORT, locale: "zh-CN" };
  await withBoardBrowserContext(options, async (context) => {
    context.setDefaultTimeout(8_000);
    const page = await context.newPage();
    const code = encodeURIComponent(await mintBoardPairingCode(server));
    await page.goto(`${server.baseUrl}${initialPath}#code=${code}`);
    const readySelector = initialPath === "/" ? SHELL_READY_SELECTOR : '[data-testid="conversation-view"]';
    await page.locator(readySelector).filter({ visible: true }).first().waitFor({ state: "visible" });
    if (device === "phone") {
      await setU18SafeAndVisualViewport(page, { top: SAFE_TOP_PX, bottom: SAFE_BOTTOM_PX });
    }
    await run(page);
  });
}

async function waitForMobileDrawerSettledOpen(page: Page): Promise<Locator> {
  const openDrawer = page.locator(OPEN_MOBILE_DRAWER_SELECTOR);
  await openDrawer.waitFor({ state: "visible" });
  await vi.waitFor(async () => {
    const box = await openDrawer.boundingBox();
    if (box === null || box.width <= 0 || Math.abs(box.x) >= 0.5) {
      throw new Error("mobile drawer slide-in transition has not settled yet");
    }
  }, { timeout: 3_000, interval: 20 });
  return openDrawer;
}

async function resolveConversationListScope(
  page: Page,
  device: BoardDevice,
): Promise<{ readonly listScope: Locator; readonly closeDrawerAfterPick: boolean }> {
  const drawer = page.getByTestId("mobile-drawer-content");
  await drawer.waitFor({ state: "detached" });
  if (device === "desktop") {
    const sidebar = page.getByTestId("sidebar-project-list");
    await sidebar.waitFor({ state: "visible" });
    return { listScope: sidebar, closeDrawerAfterPick: false };
  }
  await page.locator('[data-testid="project-list"], [data-testid="mobile-drawer-trigger"]')
    .filter({ visible: true }).first().waitFor({ state: "visible" });
  const pageList = page.getByTestId("project-list").filter({ visible: true });
  if ((await pageList.count()) > 0) {
    return { listScope: pageList.first(), closeDrawerAfterPick: false };
  }
  await press("phone", page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).first());
  const openDrawer = await waitForMobileDrawerSettledOpen(page);
  await settleFrames(page);
  const drawerList = openDrawer.getByTestId("project-list");
  await drawerList.waitFor({ state: "visible" });
  return { listScope: drawerList, closeDrawerAfterPick: true };
}

async function expandCollapsedProjectSections(device: BoardDevice, listScope: Locator): Promise<void> {
  await listScope.locator('[data-testid^="project-row-"]').filter({ visible: true }).first().waitFor({ state: "visible" });
  const collapsed = listScope.locator('[data-testid^="project-row-"] [aria-expanded="false"]').filter({ visible: true });
  for (let round = 0; round < 8 && (await collapsed.count()) > 0; round += 1) {
    await press(device, collapsed.first());
  }
}

/**
 * Opens `agentId`'s conversation on phone or desktop, waiting for the mobile drawer's 220ms slide-in and slide-out
 * portal transitions to finish completely so back-to-back conversation switches never hit a closing drawer.
 */
export async function openSwapConversation(
  page: Page,
  device: BoardDevice,
  agentId: string,
  name: string,
): Promise<Locator> {
  const { listScope, closeDrawerAfterPick } = await resolveConversationListScope(page, device);
  await expandCollapsedProjectSections(device, listScope);
  const targetRow = listScope.getByTestId(`agent-open-${agentId}`).filter({ visible: true }).first();
  await targetRow.waitFor({ state: "visible" });
  await press(device, targetRow);
  if (closeDrawerAfterPick) {
    await page.getByTestId("mobile-drawer-content").waitFor({ state: "detached" });
    await settleFrames(page);
  }
  const view = page.getByTestId("conversation-view");
  await view.getByRole("heading", { name, exact: true }).waitFor({ state: "visible" });
  return view;
}

/** Taps with a finger on phone, or clicks with a mouse (supporting `clickCount: 2` double-click) on desktop. */
export async function pressAtPoint(
  page: Page,
  device: BoardDevice,
  point: ScreenPoint,
  clickCount = 1,
): Promise<void> {
  if (device === "phone") {
    await page.touchscreen.tap(point.x, point.y);
    return;
  }
  await page.mouse.click(point.x, point.y, { clickCount });
}

async function readCenterPoint(target: Locator): Promise<ScreenPoint> {
  const enabledTarget = target.and(target.page().locator(":enabled"));
  await enabledTarget.waitFor({ state: "visible" });
  const box = await enabledTarget.boundingBox();
  if (box === null) throw new Error("target button has no visible bounding box");
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function assertPointHitsTarget(point: ScreenPoint, target: Locator): Promise<void> {
  await target.waitFor({ state: "visible" });
  const box = await target.boundingBox();
  if (box === null) throw new Error("swapped-in button has no visible bounding box");
  const hitsX = point.x >= box.x && point.x <= box.x + box.width;
  const hitsY = point.y >= box.y && point.y <= box.y + box.height;
  if (!hitsX || !hitsY) {
    throw new Error(
      `swapped-in button box (${String(box.x)},${String(box.y)} ${String(box.width)}x${String(box.height)}) does not cover press point (${String(point.x)},${String(point.y)})`,
    );
  }
}

function isAnswerHttpRequest(request: Request): boolean {
  return request.method() === "POST" && /\/api\/questions\/[^/]+\/answer$/u.test(new URL(request.url()).pathname);
}

async function collectStatuses(pending: readonly Promise<Response | null>[]): Promise<readonly number[]> {
  const responses = await Promise.all(pending);
  return responses.flatMap((res) => (res === null ? [] : [res.status()]));
}

interface DoublePressAcrossSwapParams {
  readonly page: Page;
  readonly device: BoardDevice;
  readonly firstButton: Locator;
  readonly freshCardMarker: Locator;
  readonly freshButton: Locator;
}

export interface SwapTimingRecorder {
  readonly armSecondPress: () => Promise<void>;
  readonly readPaintedAtMs: () => Promise<number>;
  readonly readSecondPressedAtMs: () => Promise<number>;
  readonly dispose: () => Promise<void>;
}

const SWAP_TIMING_RECORDER_GLOBAL = "__orcaSwapTimingRecorder";

export async function armSwapTimingRecorder(page: Page): Promise<SwapTimingRecorder> {
  await page.evaluate(`(() => {
    const key = ${JSON.stringify(SWAP_TIMING_RECORDER_GLOBAL)};
    const prev = window[key];
    if (prev && typeof prev.dispose === "function") {
      prev.dispose();
    }
    const panelSelector = '[data-testid^="approval-dock-"], [data-testid^="ask-user-dock-"]';
    const dockSelector = '[data-testid="approval-dock"], [data-testid="ask-user-dock"]';
    const readPanelId = () => {
      const panel = document.querySelector(panelSelector);
      return panel ? (panel.getAttribute("data-testid") ?? "") : "";
    };
    const initialDock = document.querySelector(dockSelector);
    const initialPanelId = readPanelId();
    let sawDetached = initialDock === null;
    let paintTriggered = false;
    let raf1 = 0;
    let raf2 = 0;
    let secondPressedAtMs = null;
    let paintedResolve = null;
    const paintedPromise = new Promise((resolve) => {
      paintedResolve = resolve;
    });
    let pressListening = false;
    const onPointerDown = (event) => {
      if (!pressListening) return;
      pressListening = false;
      secondPressedAtMs = event.timeStamp;
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    const checkSwap = () => {
      if (paintTriggered) return;
      const dock = document.querySelector(dockSelector);
      if (dock === null) {
        sawDetached = true;
        return;
      }
      const panelId = readPanelId();
      const swappedByPanelId = panelId !== "" && panelId !== initialPanelId;
      const swappedByDetached = sawDetached && panelId !== "";
      if (!swappedByPanelId && !swappedByDetached) return;
      paintTriggered = true;
      observer.disconnect();
      raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => {
          if (paintedResolve !== null) {
            paintedResolve(performance.now());
          }
        });
      });
    };
    const observer = new MutationObserver(checkSwap);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-testid"] });
    const dispose = () => {
      observer.disconnect();
      if (raf1 !== 0) cancelAnimationFrame(raf1);
      if (raf2 !== 0) cancelAnimationFrame(raf2);
      window.removeEventListener("pointerdown", onPointerDown, true);
      pressListening = false;
      if (window[key] === recorder) {
        delete window[key];
      }
    };
    const recorder = {
      armSecondPress: () => {
        secondPressedAtMs = null;
        pressListening = true;
      },
      readPaintedAtMs: () => paintedPromise,
      readSecondPressedAtMs: () => secondPressedAtMs,
      dispose,
    };
    window[key] = recorder;
  })()`);
  return {
    armSecondPress: async () => {
      await page.evaluate(`window[${JSON.stringify(SWAP_TIMING_RECORDER_GLOBAL)}]?.armSecondPress()`);
    },
    readPaintedAtMs: async () => {
      const raw: unknown = await page.evaluate(`window[${JSON.stringify(SWAP_TIMING_RECORDER_GLOBAL)}]?.readPaintedAtMs()`);
      return z.number().parse(raw);
    },
    readSecondPressedAtMs: async () => {
      const raw: unknown = await page.evaluate(`window[${JSON.stringify(SWAP_TIMING_RECORDER_GLOBAL)}]?.readSecondPressedAtMs()`);
      return z.number().parse(raw);
    },
    dispose: async () => {
      await page.evaluate(`window[${JSON.stringify(SWAP_TIMING_RECORDER_GLOBAL)}]?.dispose()`);
    },
  };
}

export async function pressSecondWithRecordedTime(
  page: Page,
  device: BoardDevice,
  point: ScreenPoint,
  clickCount: number,
  recorder: SwapTimingRecorder,
): Promise<number> {
  await recorder.armSecondPress();
  await pressAtPoint(page, device, point, clickCount);
  return recorder.readSecondPressedAtMs();
}

export async function waitForFreshCardPainted(
  page: Page,
  freshCardMarker: Locator,
  point: ScreenPoint,
  freshButton: Locator,
  recorder?: SwapTimingRecorder,
): Promise<number> {
  await freshCardMarker.waitFor({ state: "visible" });
  await assertPointHitsTarget(point, freshButton);
  if (recorder !== undefined) {
    return recorder.readPaintedAtMs();
  }
  const raw: unknown = await page.evaluate(
    "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(performance.now()))))",
  );
  return z.number().parse(raw);
}

const MAX_SWAP_TIMING_ATTEMPTS = 3;
const SWAP_PRESS_DEADLINE_MS = 450;

export function formatSwapTiming(outcome: Pick<DoublePressAcrossSwapOutcome, "freshCardPaintedAtMs" | "secondPressedAtMs">): string {
  const deltaMs = outcome.secondPressedAtMs - outcome.freshCardPaintedAtMs;
  return `freshCardPaintedAtMs=${outcome.freshCardPaintedAtMs.toFixed(1)}, secondPressedAtMs=${outcome.secondPressedAtMs.toFixed(1)}, delta=${deltaMs.toFixed(1)}ms`;
}

export async function runWithSwapPressDeadlineRetry(
  label: string,
  runAttempt: (
    onMeasured: (
      outcome: Pick<DoublePressAcrossSwapOutcome, "freshCardPaintedAtMs" | "secondPressedAtMs">,
    ) => boolean,
  ) => Promise<void>,
  onExhausted: (label: string, maxAttempts: number, deadlineMs: number) => Error,
): Promise<void> {
  for (let round = 1; round <= MAX_SWAP_TIMING_ATTEMPTS; round += 1) {
    const state = { measured: false, withinDeadline: false };
    const onMeasured = (
      outcome: Pick<DoublePressAcrossSwapOutcome, "freshCardPaintedAtMs" | "secondPressedAtMs">,
    ): boolean => {
      state.measured = true;
      const deltaMs = outcome.secondPressedAtMs - outcome.freshCardPaintedAtMs;
      const timing = formatSwapTiming(outcome);
      process.stdout.write(`[swap-timing] ${label} (${String(round)}/${String(MAX_SWAP_TIMING_ATTEMPTS)}): ${timing}\n`);
      state.withinDeadline = deltaMs < SWAP_PRESS_DEADLINE_MS;
      return state.withinDeadline;
    };
    await runAttempt(onMeasured);
    if (!state.measured) {
      throw new Error(`${label} missing freshCardPaintedAtMs / secondPressedAtMs`);
    }
    if (state.withinDeadline) {
      return;
    }
  }
  throw onExhausted(label, MAX_SWAP_TIMING_ATTEMPTS, SWAP_PRESS_DEADLINE_MS);
}

export async function armPrePaintStallOnMarker(
  page: Page,
  dockTestId: "approval-dock" | "ask-user-dock",
  markerText: string,
  stallMs: number,
): Promise<void> {
  await page.evaluate(`(() => {
    const testId = ${JSON.stringify(dockTestId)};
    const text = ${JSON.stringify(markerText)};
    const durationMs = ${String(stallMs)};
    const hasMarker = () => {
      const dock = document.querySelector('[data-testid="' + testId + '"]');
      return dock !== null && (dock.textContent ?? "").includes(text);
    };
    if (hasMarker()) return;
    const observer = new MutationObserver(() => {
      if (!hasMarker()) return;
      observer.disconnect();
      const startMs = performance.now();
      while (performance.now() - startMs < durationMs) {
        void 0;
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  })()`);
}

export interface DetachedGapSwapOutcome extends DoublePressAcrossSwapOutcome {
  readonly dockHiddenAtMs: number;
  readonly detachedDurationMs: number;
}

async function pressSecondAndCollect(
  page: Page,
  device: BoardDevice,
  point: ScreenPoint,
  recorder: SwapTimingRecorder,
): Promise<{ readonly secondPressedAtMs: number; readonly secondAnswerStatuses: readonly number[] }> {
  const secondPending: Promise<Response | null>[] = [];
  const onRequest = (request: Request): void => {
    if (isAnswerHttpRequest(request)) secondPending.push(request.response());
  };
  page.on("request", onRequest);
  let secondPressedAtMs: number;
  try {
    secondPressedAtMs = await pressSecondWithRecordedTime(page, device, point, 2, recorder);
    await settleFrames(page);
  } finally {
    page.off("request", onRequest);
  }
  const secondAnswerStatuses = await collectStatuses(secondPending);
  return { secondPressedAtMs, secondAnswerStatuses };
}

export async function doublePressAcrossDetachedGap(params: {
  readonly page: Page;
  readonly device: BoardDevice;
  readonly dock: Locator;
  readonly firstButton: Locator;
  readonly freshCardMarker: Locator;
  readonly freshButton: Locator;
  readonly onDetached?: (dockHiddenAtMs: number) => Promise<void>;
}): Promise<DetachedGapSwapOutcome> {
  const { page, device, dock, firstButton, freshCardMarker, freshButton, onDetached } = params;
  const point = await readCenterPoint(firstButton);
  const recorder = await armSwapTimingRecorder(page);
  try {
    const firstAnswer = page.waitForResponse(isAnswerPost);
    await pressAtPoint(page, device, point, 1);
    const firstStatus = (await firstAnswer).status();
    await dock.waitFor({ state: "detached" });
    const dockHiddenAtMs = await page.evaluate(() => performance.now());
    if (onDetached !== undefined) {
      await onDetached(dockHiddenAtMs);
    }
    const freshCardPaintedAtMs = await waitForFreshCardPainted(page, freshCardMarker, point, freshButton, recorder);
    const detachedDurationMs = freshCardPaintedAtMs - dockHiddenAtMs;
    const { secondPressedAtMs, secondAnswerStatuses } = await pressSecondAndCollect(page, device, point, recorder);
    return {
      firstStatus,
      point,
      swappedAtMs: freshCardPaintedAtMs,
      dockHiddenAtMs,
      detachedDurationMs,
      freshCardPaintedAtMs,
      secondPressedAtMs,
      secondAnswerStatuses,
    };
  } finally {
    await recorder.dispose();
  }
}

export async function doublePressAcrossCardSwap(
  params: DoublePressAcrossSwapParams,
): Promise<DoublePressAcrossSwapOutcome> {
  const { page, device, firstButton, freshCardMarker, freshButton } = params;
  const point = await readCenterPoint(firstButton);
  const recorder = await armSwapTimingRecorder(page);
  try {
    const firstAnswer = page.waitForResponse(isAnswerPost);
    await pressAtPoint(page, device, point, 1);
    const firstStatus = (await firstAnswer).status();
    const freshCardPaintedAtMs = await waitForFreshCardPainted(page, freshCardMarker, point, freshButton, recorder);
    const { secondPressedAtMs, secondAnswerStatuses } = await pressSecondAndCollect(page, device, point, recorder);
    return {
      firstStatus,
      point,
      swappedAtMs: freshCardPaintedAtMs,
      freshCardPaintedAtMs,
      secondPressedAtMs,
      secondAnswerStatuses,
    };
  } finally {
    await recorder.dispose();
  }
}

/** Waits on the page's monotonic clock until at least `minElapsedMs` have passed since `sinceMs`. */
export async function waitPastReadPause(page: Page, sinceMs: number, minElapsedMs = 1_550): Promise<void> {
  await page.waitForFunction(
    ({ start, wait }: { readonly start: number; readonly wait: number }) => performance.now() - start >= wait,
    { start: sinceMs, wait: minElapsedMs },
  );
}

/**
 * Lets the first `POST /api/questions/{id}/answer` execute against the real backend, then immediately advances `ai`
 * to `nextCall` before delivering that 200 response back to the browser so the next card swaps right into the dock.
 */
export async function advanceAiBeforeFirstAnswerReturns(
  page: Page,
  board: ObservedBoard,
  ai: HandStartedClaude,
  nextCall: ClaudeCall,
): Promise<{ readonly markAfterFirst: () => number }> {
  let advanced = false;
  let mark = 0;
  await page.route(
    (url) => url.pathname.startsWith(`${API_PREFIX}/questions/`) && url.pathname.endsWith("/answer"),
    async (route) => {
      if (advanced || route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      advanced = true;
      const response = await route.fetch();
      ai.moveOn(board, nextCall);
      await ai.stopNoticed(board);
      mark = board.core.calls().length;
      await route.fulfill({ response });
    },
  );
  return { markAfterFirst: () => mark };
}

/** Registers a hook-reported question for `agentId` so multiple pending cards can queue in order on one agent. */
export async function registerQueuedHookCard(
  board: ObservedBoard,
  agentId: string,
  payload: unknown,
): Promise<QueuedHookCard> {
  const boundAgentId = AgentIdSchema.parse(agentId);
  const { token } = board.server.authService.issueCredential(
    { kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId: boundAgentId },
    300,
    { origin: "restricted_hook", boundAgentId },
  );
  const id = QuestionIdSchema.parse(await registerSeg5Question(board.server, token, payload));
  const hookAuth = board.server.authService.authenticateBearerHeaderWithMeta(`Bearer ${token}`);
  if (hookAuth === null) throw new Error("failed to authenticate issued hook token");
  board.server.questionService
    .waitQuestion(hookAuth, { questionId: id, timeoutSeconds: 30 })
    .catch((err: unknown) => {
      board.server.logger.warn("queued_hook_wait_failed", { error: err });
    });
  return {
    id,
    isPending: async () => (await pullAllCards(board)).some((card) => card.id === id),
    waitOutcome: async () => {
      const reply = await deviceApi(
        board.server,
        "POST",
        `/questions/${encodeURIComponent(id)}/wait`,
        { token, body: { timeoutSeconds: 1 } },
      );
      return parseJson(reply.text, z.unknown());
    },
  };
}
