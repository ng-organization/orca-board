import { buildAlertNavigationUrl } from "@orca-board/contract";
import type { Locator, Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ResolvedBoardDist } from "../board-browser-test-fixture.ts";
import { pickAndSubmit } from "../board-observed-claude-ask-1058-page-test-fixture.ts";
import {
  PHONE, isAnswerPost, press, readLayout, type BoardDevice,
} from "../board-observed-question-keys-page-test-fixture.ts";
import { resolveObservedBoardDist, type FakeAiSpec, type ObservedBoard } from "../board-observed-question-keys-test-fixture.ts";
import {
  advanceAiBeforeFirstAnswerReturns,
  armPrePaintStallOnMarker,
  armSwapTimingRecorder,
  doublePressAcrossCardSwap,
  doublePressAcrossDetachedGap,
  formatSwapTiming,
  openSwapConversation,
  pressAtPoint,
  pressSecondWithRecordedTime,
  registerQueuedHookCard,
  runWithSwapPressDeadlineRetry,
  waitForFreshCardPainted,
  waitPastReadPause,
  withSwapBoardPage,
  withSwapTestBoard,
  type DoublePressAcrossSwapOutcome,
  type QueuedHookCard,
  type ScreenPoint,
} from "./approval-card-swap-double-tap-test-fixture.ts";
import { HandStartedClaude, askCall, bashCall, keepOldList, pullUntil, type ClaudeCall } from "./stale-question-card-test-fixture.ts";

const ALLOW_BUTTON_NAME = /^(?:允许这一次|批准|允许)$/u;
const SUBMIT_BUTTON_NAME = "提交";
const YES_OUTCOME = { index: 0, label: "Yes", freeText: false };
const GO_LABEL = "继续";
const STOP_LABEL = "先停下";
const CHOICE_QUESTION = "现在继续往下执行吗？";
const GO_OUTCOME = { index: 1, label: GO_LABEL, freeText: false };

const STAGE_PACK = {
  mark: "pnpm run stage:pack",
  call: bashCall("toolu_stage_pack", "pnpm run stage:pack", "在临时目录里打包假构建产物"),
};
const PROD_SHIP = {
  mark: "pnpm run prod:ship",
  call: bashCall("toolu_prod_ship", "pnpm run prod:ship", "把编造的发版包推上线上环境并立即对外生效"),
};

function makeChoiceCall(toolUseId: string, header: string, consequence: string): ClaudeCall {
  return askCall(toolUseId, {
    intro: "下一步要交办人拍板。",
    header,
    question: CHOICE_QUESTION,
    options: [
      { label: STOP_LABEL, description: "留在原地不动" },
      { label: GO_LABEL, description: consequence },
    ],
  });
}

function makeHookChoicePayload(consequence: string): Readonly<Record<string, unknown>> {
  return {
    source: "hook",
    kind: "ask_user",
    askUser: {
      items: [{
        question: CHOICE_QUESTION,
        multiSelect: false,
        allowFreeText: false,
        options: [
          { label: STOP_LABEL, description: "留在原地不动" },
          { label: GO_LABEL, description: consequence },
        ],
      }],
    },
  };
}

const CLEAN_CACHE_CHOICE = {
  mark: "只清理本机临时缓存目录",
  call: makeChoiceCall("toolu_clean_cache", "清理缓存", "只清理本机临时缓存目录"),
};
const SHIP_PROD_CHOICE = {
  mark: "直接推上线上环境并立即对外生效",
  call: makeChoiceCall("toolu_ship_prod", "发布上线", "直接推上线上环境并立即对外生效"),
};

let boardDist: ResolvedBoardDist | null = null;

beforeAll(async () => {
  boardDist = await resolveObservedBoardDist();
});

afterAll(async () => {
  await boardDist?.cleanup();
});

function retryWithSwapDeadline(
  label: string,
  runAttempt: Parameters<typeof runWithSwapPressDeadlineRetry>[1],
): Promise<void> {
  return runWithSwapPressDeadlineRetry(
    label,
    runAttempt,
    (name, maxAttempts, deadlineMs) =>
      new Error(`机器太慢，没测成：${name} 连续 ${String(maxAttempts)} 回 delta >= ${String(deadlineMs)}ms`),
  );
}

function newReleaseClaude(first: ClaudeCall): HandStartedClaude {
  return new HandStartedClaude({ address: "t2", name: "claude-release", pid: 159_201 }, first);
}

async function openDockOnOldCard(
  page: Page,
  device: BoardDevice,
  ai: HandStartedClaude,
  dockTestId: "approval-dock" | "ask-user-dock",
  oldMark: string,
): Promise<Locator> {
  const view = await openSwapConversation(page, device, ai.agentId, ai.spec.name);
  const dock = view.getByTestId(dockTestId);
  await dock.getByText(oldMark).first().waitFor({ state: "visible" });
  return dock;
}

async function prepareStaleCardSwap(
  board: ObservedBoard,
  oldPage: Page,
  freshPage: Page,
  oldDevice: BoardDevice,
  freshDevice: BoardDevice,
  ai: HandStartedClaude,
  dockTestId: "approval-dock" | "ask-user-dock",
  oldMark: string,
  freshCall: ClaudeCall,
  freshMark: string,
): Promise<Locator> {
  const [oldDock, freshDock] = await Promise.all([
    openDockOnOldCard(oldPage, oldDevice, ai, dockTestId, oldMark),
    openDockOnOldCard(freshPage, freshDevice, ai, dockTestId, oldMark),
  ]);
  const link = await keepOldList(oldPage, board);
  ai.moveOn(board, freshCall);
  await freshDock.getByText(freshMark).first().waitFor({ state: "visible" });
  await vi.waitFor(() => {
    if (link.oldListsServed() === 0) throw new Error("lagging board has not pulled the held question list yet");
  }, { timeout: 3_000, interval: 20 });
  return oldDock;
}

async function pressPointAndWaitAnswer(page: Page, device: BoardDevice, point: ScreenPoint): Promise<number> {
  const answered = page.waitForResponse(isAnswerPost);
  await pressAtPoint(page, device, point, 1);
  return (await answered).status();
}

function doublePressAllowAcrossSwap(
  page: Page,
  device: BoardDevice,
  dock: Locator,
  freshMark: string,
): Promise<DoublePressAcrossSwapOutcome> {
  const allowButton = dock.getByRole("button", { name: ALLOW_BUTTON_NAME });
  return doublePressAcrossCardSwap({
    page,
    device,
    firstButton: allowButton,
    freshCardMarker: dock.getByText(freshMark).first(),
    freshButton: allowButton,
  });
}

function doublePressSubmitAcrossSwap(
  page: Page,
  device: BoardDevice,
  dock: Locator,
  freshMark: string,
): Promise<DoublePressAcrossSwapOutcome> {
  const submitButton = dock.getByRole("button", { name: SUBMIT_BUTTON_NAME, exact: true });
  return doublePressAcrossCardSwap({
    page,
    device,
    firstButton: submitButton,
    freshCardMarker: dock.getByText(freshMark).first(),
    freshButton: submitButton,
  });
}

async function doublePressStaleApprovalCard(
  board: ObservedBoard,
  oldPage: Page,
  freshPage: Page,
  device: BoardDevice,
  ai: HandStartedClaude,
): Promise<{ readonly dock: Locator; readonly swap: DoublePressAcrossSwapOutcome; readonly markBefore: number }> {
  const companion: BoardDevice = device === "phone" ? "desktop" : "phone";
  const dock = await prepareStaleCardSwap(
    board, oldPage, freshPage, device, companion, ai,
    "approval-dock", STAGE_PACK.mark, PROD_SHIP.call, PROD_SHIP.mark,
  );
  const markBefore = board.core.calls().length;
  const swap = await doublePressAllowAcrossSwap(oldPage, device, dock, PROD_SHIP.mark);
  return { dock, swap, markBefore };
}

describe("批准卡换卡瞬间连点两次或双击，第二下绝不批到新卡；停下来看过再点才批", () => {
  it("第 1 条（390×844 手机触屏）：点旧卡「允许」时终端已换题（后台零按键换新卡），新卡一出来同一位置马上再点一下：终端一个键都没收到，新卡还在", async () => {
    const ai = newReleaseClaude(STAGE_PACK.call);
    await withSwapTestBoard([ai.spec], boardDist?.distDir ?? "", (board) =>
      withSwapBoardPage(board.server, "phone", (phonePage) =>
        withSwapBoardPage(board.server, "desktop", async (desktopPage) => {
          const { dock, swap, markBefore } = await doublePressStaleApprovalCard(board, phonePage, desktopPage, "phone", ai);

          expect(swap.firstStatus, "旧卡作答被后台打回").toBeGreaterThanOrEqual(400);
          expect(swap.secondAnswerStatuses, "连点的第二下没有发出或没有被收下新卡作答").toEqual([]);
          expect(
            {
              keys: ai.keysSince(board, markBefore).keyCalls,
              stray: board.core.strayKeys(ai.spec.address),
              outcome: board.core.outcome(ai.spec.address),
            },
            "从第一下点旧卡到第二下落在同一位置，终端一个键都没收到",
          ).toEqual({ keys: [], stray: [], outcome: null });
          expect(await dock.getByText(PROD_SHIP.mark).first().isVisible(), "新卡仍然停在原处等交办人看").toBe(true);
          expect(await dock.getByText(STAGE_PACK.mark).count(), "旧卡已经换掉").toBe(0);

          const layout = await readLayout(dock);
          expect(layout.scrollWidth, "390 宽手机下不横向溢出").toBeLessThanOrEqual(layout.clientWidth + 1);
          expect(layout.box.right, "卡片右缘不出屏幕").toBeLessThanOrEqual(PHONE.width + 1);
        })));
  });

  it("第 2 条（390×844 手机触屏）：同上换卡连点第二下被拦住后，隔 1.5 秒以上重新点一下同一位置：照常批下新卡", async () => {
    const ai = newReleaseClaude(STAGE_PACK.call);
    await withSwapTestBoard([ai.spec], boardDist?.distDir ?? "", (board) =>
      withSwapBoardPage(board.server, "phone", (phonePage) =>
        withSwapBoardPage(board.server, "desktop", async (desktopPage) => {
          const { dock, swap, markBefore } = await doublePressStaleApprovalCard(board, phonePage, desktopPage, "phone", ai);

          expect(ai.keysSince(board, markBefore).keyCalls, "前提：连点的第二下没有按到终端").toEqual([]);
          expect(await dock.getByText(PROD_SHIP.mark).first().isVisible(), "前提：新卡还在屏幕上").toBe(true);

          await waitPastReadPause(phonePage, swap.swappedAtMs);
          expect(await pressPointAndWaitAnswer(phonePage, "phone", swap.point), "隔 1.5 秒以上再点，后台收下").toBeLessThan(300);
          expect(board.core.outcome(ai.spec.address), "终端选中新卡的允许项").toEqual(YES_OUTCOME);
        })));
  });

  it("第 3 条·终端连出下一题（390×844 手机触屏）：第一下真批完上一题，下一题紧接着顶上同一位置，连点的第二下不算；隔 1.5 秒再点才批下一题", async () => {
    await retryWithSwapDeadline("第 3 条·终端连出下一题", async (onMeasured) => {
      const ai = newReleaseClaude(STAGE_PACK.call);
      await withSwapTestBoard([ai.spec], boardDist?.distDir ?? "", (board) =>
        withSwapBoardPage(board.server, "phone", async (page) => {
          const dock = await openDockOnOldCard(page, "phone", ai, "approval-dock", STAGE_PACK.mark);
          const progression = await advanceAiBeforeFirstAnswerReturns(page, board, ai, PROD_SHIP.call);
          const swap = await doublePressAllowAcrossSwap(page, "phone", dock, PROD_SHIP.mark);
          if (!onMeasured(swap)) return;

          const timing = formatSwapTiming(swap);
          expect(swap.firstStatus, `第一下真批完了第一题（${timing}）`).toBeLessThan(300);
          expect(swap.secondAnswerStatuses, `紧接着落在新卡同一位置的第二下不算（${timing}）`).toEqual([]);
          expect(
            ai.keysSince(board, progression.markAfterFirst()).keyCalls,
            `换上第二题之后终端一个键都没收到（${timing}）`,
          ).toEqual([]);
          expect(await dock.getByText(PROD_SHIP.mark).first().isVisible(), `第二题的新卡还在屏幕上（${timing}）`).toBe(true);

          await waitPastReadPause(page, swap.swappedAtMs);
          expect(await pressPointAndWaitAnswer(page, "phone", swap.point), "隔 1.5 秒以上再点，第二题照常批").toBeLessThan(300);
          expect(ai.keysSince(board, progression.markAfterFirst()).keyCalls.length, "这时终端才收到第二题的按键").toBeGreaterThan(0);
        }));
    });
  });

  it("第 3 条·排队下一题当场顶上来（390×844 手机触屏）：前一张点完移除、队列里的下一张当场顶上同一位置，连点的第二下不算", async () => {
    const ai = newReleaseClaude(STAGE_PACK.call);
    await withSwapTestBoard([ai.spec], boardDist?.distDir ?? "", async (board) => {
      await pullUntil(board, ai.agentId);
      const firstHook: QueuedHookCard = await registerQueuedHookCard(board, ai.agentId, {
        source: "hook",
        kind: "approval",
        approval: { toolName: "Bash", summary: "打包暂存产物", command: STAGE_PACK.mark, inputPreview: null, suggestions: [] },
      });
      const secondHook: QueuedHookCard = await registerQueuedHookCard(board, ai.agentId, {
        source: "hook",
        kind: "approval",
        approval: { toolName: "Bash", summary: "推上线上环境", command: PROD_SHIP.mark, inputPreview: null, suggestions: [] },
      });

      await withSwapBoardPage(board.server, "phone", async (page) => {
        const dock = await openDockOnOldCard(page, "phone", ai, "approval-dock", STAGE_PACK.mark);
        const swap = await doublePressAllowAcrossSwap(page, "phone", dock, PROD_SHIP.mark);

        expect(swap.firstStatus, "第一张批准卡正常批掉").toBeLessThan(300);
        expect(await firstHook.waitOutcome()).toMatchObject({ status: "answered", answer: { kind: "approval", decision: "allow" } });
        expect(swap.secondAnswerStatuses, "连点的第二下没有提交当场顶上来的第二张卡").toEqual([]);
        expect(await secondHook.isPending(), "第二张批准卡在后台仍处于待答").toBe(true);
        expect(await dock.getByText(PROD_SHIP.mark).first().isVisible(), "第二张批准卡仍在屏幕上").toBe(true);

        await waitPastReadPause(page, swap.swappedAtMs);
        expect(await pressPointAndWaitAnswer(page, "phone", swap.point), "隔 1.5 秒以上再点，第二张批准卡照常批").toBeLessThan(300);
        expect(await secondHook.waitOutcome()).toMatchObject({ status: "answered", answer: { kind: "approval", decision: "allow" } });
      });
    });
  });

  it("第 4 条（1280×800 电脑鼠标双击）：点旧卡「允许」换上新卡时同一位置鼠标双击，终端一个键都不按、新卡还在；隔 1.5 秒再单击照常批", async () => {
    const ai = newReleaseClaude(STAGE_PACK.call);
    await withSwapTestBoard([ai.spec], boardDist?.distDir ?? "", (board) =>
      withSwapBoardPage(board.server, "desktop", (desktopPage) =>
        withSwapBoardPage(board.server, "phone", async (phonePage) => {
          const { dock, swap, markBefore } = await doublePressStaleApprovalCard(board, desktopPage, phonePage, "desktop", ai);

          expect(swap.firstStatus, "旧卡作答被后台打回").toBeGreaterThanOrEqual(400);
          expect(swap.secondAnswerStatuses, "鼠标双击的第二下没有提交新卡").toEqual([]);
          expect(
            { keys: ai.keysSince(board, markBefore).keyCalls, outcome: board.core.outcome(ai.spec.address) },
            "鼠标双击跨换卡时终端一个键都没收到",
          ).toEqual({ keys: [], outcome: null });
          expect(await dock.getByText(PROD_SHIP.mark).first().isVisible(), "新卡仍在屏幕上").toBe(true);

          await waitPastReadPause(desktopPage, swap.swappedAtMs);
          expect(await pressPointAndWaitAnswer(desktopPage, "desktop", swap.point), "隔 1.5 秒后重新单击，后台收下").toBeLessThan(300);
          expect(board.core.outcome(ai.spec.address), "终端选中新卡的允许项").toEqual(YES_OUTCOME);
        })));
  });
});

describe("第 5 条：选择题卡换卡瞬间连点两次，第二下同样不许答掉新卡；看过再点才生效", () => {
  it("第 5 条·已带草稿的下一张选择题卡顶上来（390×844 手机触屏）：第一下提交完上一张、下一张带着先前点过的选项顶上同一位置，连点「提交」的第二下不算；隔 1.5 秒再点才交", async () => {
    const ai = newReleaseClaude(CLEAN_CACHE_CHOICE.call);
    const neighbour = new HandStartedClaude({ address: "t3", name: "claude-helper", pid: 159_202 }, STAGE_PACK.call);
    await withSwapTestBoard([ai.spec, neighbour.spec], boardDist?.distDir ?? "", async (board) => {
      await pullUntil(board, ai.agentId);
      const firstAsk = await registerQueuedHookCard(board, ai.agentId, makeHookChoicePayload(CLEAN_CACHE_CHOICE.mark));
      const secondAsk = await registerQueuedHookCard(board, ai.agentId, makeHookChoicePayload(SHIP_PROD_CHOICE.mark));
      const alertPath = buildAlertNavigationUrl({ agentId: ai.agentId, focus: "waiting", questionId: secondAsk.id });

      await withSwapBoardPage(board.server, "phone", async (page) => {
        const secondDock = page.getByTestId("ask-user-dock");
        await secondDock.getByText(SHIP_PROD_CHOICE.mark).first().waitFor({ state: "visible" });
        await press("phone", secondDock.getByText(GO_LABEL, { exact: true }));
        await secondDock.locator('[data-selected="true"]').first().waitFor({ state: "visible" });

        await openSwapConversation(page, "phone", neighbour.agentId, neighbour.spec.name);
        const dock = await openDockOnOldCard(page, "phone", ai, "ask-user-dock", CLEAN_CACHE_CHOICE.mark);
        await press("phone", dock.getByText(GO_LABEL, { exact: true }));
        await dock.locator('[data-selected="true"]').first().waitFor({ state: "visible" });
        const swap = await doublePressSubmitAcrossSwap(page, "phone", dock, SHIP_PROD_CHOICE.mark);

        expect(swap.firstStatus, "第一张选择题卡正常提交").toBeLessThan(300);
        expect(await firstAsk.waitOutcome()).toMatchObject({ status: "answered" });
        expect(swap.secondAnswerStatuses, "连点「提交」的第二下没有把刚顶上来的第二张选择题卡交出去").toEqual([]);
        expect(await secondAsk.isPending(), "第二张选择题卡在后台仍处于待答").toBe(true);
        expect(await dock.getByText(SHIP_PROD_CHOICE.mark).first().isVisible(), "第二张选择题卡仍在屏幕上").toBe(true);

        await waitPastReadPause(page, swap.swappedAtMs);
        expect(await pressPointAndWaitAnswer(page, "phone", swap.point), "隔 1.5 秒以上再点「提交」，第二张选择题卡照常提交").toBeLessThan(300);
        expect(await secondAsk.waitOutcome()).toMatchObject({ status: "answered" });
      }, alertPath);
    });
  });

  it("第 5 条·手动起的终端旧选择题卡换新选择题卡（390×844 手机触屏）：旧卡点「提交」换新卡时同一位置连点两次，终端零按键且新卡未误交；隔 1.5 秒选好再交照常按", async () => {
    const ai = newReleaseClaude(CLEAN_CACHE_CHOICE.call);
    await withSwapTestBoard([ai.spec], boardDist?.distDir ?? "", (board) =>
      withSwapBoardPage(board.server, "phone", (phonePage) =>
        withSwapBoardPage(board.server, "desktop", async (desktopPage) => {
          const dock = await prepareStaleCardSwap(
            board, phonePage, desktopPage, "phone", "desktop", ai,
            "ask-user-dock", CLEAN_CACHE_CHOICE.mark, SHIP_PROD_CHOICE.call, SHIP_PROD_CHOICE.mark,
          );
          await press("phone", dock.getByText(GO_LABEL, { exact: true }));
          await dock.locator('[data-selected="true"]').first().waitFor({ state: "visible" });
          const markBefore = board.core.calls().length;
          const swap = await doublePressSubmitAcrossSwap(phonePage, "phone", dock, SHIP_PROD_CHOICE.mark);

          expect(swap.firstStatus, "旧选择题卡作答被后台打回").toBeGreaterThanOrEqual(400);
          expect(swap.secondAnswerStatuses, "连点的第二下没有提交新选择题卡").toEqual([]);
          expect(
            { keys: ai.keysSince(board, markBefore).keyCalls, outcome: board.core.outcome(ai.spec.address) },
            "终端一个键都没收到",
          ).toEqual({ keys: [], outcome: null });
          expect(await dock.getByText(SHIP_PROD_CHOICE.mark).first().isVisible(), "新选择题卡仍在屏幕上").toBe(true);

          await waitPastReadPause(phonePage, swap.swappedAtMs);
          expect(await pickAndSubmit(phonePage, "phone", dock, [GO_LABEL], SUBMIT_BUTTON_NAME), "隔 1.5 秒后选好并提交，后台收下").toBeLessThan(300);
          expect(board.core.outcome(ai.spec.address), "终端选中新选择题卡对应项").toEqual(GO_OUTCOME);
        })));
  });
});

describe("第 6 条：平常只点一次的不变慢，页面上头一张不是换上来的卡一出现立刻点就生效", () => {
  it.each(["phone", "desktop"] as const)("第 6 条·头一张批准卡（%s）：打开对话看到头一张批准卡立刻点一次「允许」，不用等半秒当场批下", async (device) => {
    const ai = newReleaseClaude(STAGE_PACK.call);
    await withSwapTestBoard([ai.spec], boardDist?.distDir ?? "", (board) =>
      withSwapBoardPage(board.server, device, async (page) => {
        const dock = await openDockOnOldCard(page, device, ai, "approval-dock", STAGE_PACK.mark);
        const allowButton = dock.getByRole("button", { name: ALLOW_BUTTON_NAME });
        const answered = page.waitForResponse(isAnswerPost);
        await press(device, allowButton);
        expect((await answered).status(), "头一张批准卡露面即点一次就生效").toBeLessThan(300);
        expect(board.core.outcome(ai.spec.address)).toEqual(YES_OUTCOME);
      }));
  });

  it("第 6 条·头一张选择题卡（390×844 手机触屏）：打开对话看到头一张选择题卡立刻点选并提交，不用等半秒当场生效", async () => {
    const ai = newReleaseClaude(CLEAN_CACHE_CHOICE.call);
    await withSwapTestBoard([ai.spec], boardDist?.distDir ?? "", (board) =>
      withSwapBoardPage(board.server, "phone", async (page) => {
        const dock = await openDockOnOldCard(page, "phone", ai, "ask-user-dock", CLEAN_CACHE_CHOICE.mark);
        expect(await pickAndSubmit(page, "phone", dock, [GO_LABEL], SUBMIT_BUTTON_NAME), "头一张选择题卡露面即选即交当场生效").toBeLessThan(300);
        expect(board.core.outcome(ai.spec.address)).toEqual(GO_OUTCOME);
      }));
  });

  it("第 6 条·原本底下是输入框没有卡（390×844 手机触屏）：AI 第一次停下来弹出头一张批准卡，一露面立刻点一次就生效", async () => {
    const workingSpec: FakeAiSpec = {
      address: "t2",
      name: "claude-first-card",
      pid: 159_203,
      status: { state: "working", app: "claude-code", msg: "Running" },
      statusMs: Date.parse("2026-12-18T08:02:00.000Z"),
      conversation: [],
      screen: { kind: "text", text: "✻ Running… (esc to interrupt)" },
    };
    await withSwapTestBoard([workingSpec], boardDist?.distDir ?? "", (board) =>
      withSwapBoardPage(board.server, "phone", async (page) => {
        const view = await openSwapConversation(page, "phone", "m1:t2", workingSpec.name);
        await view.getByTestId("message-composer").waitFor({ state: "visible" });

        const blockedMs = Date.parse("2026-12-18T08:03:00.000Z");
        board.core.setScreen("t2", STAGE_PACK.call.screen);
        board.herdr.patchTerminal("t2", { status: STAGE_PACK.call.status, reported: true, statusMs: blockedMs });
        board.herdr.emitEvent({
          type: "status",
          terminal: "t2",
          data: { status: STAGE_PACK.call.status, reported: true, status_ms: blockedMs },
        });

        const allowButton = view.getByTestId("approval-dock").getByRole("button", { name: ALLOW_BUTTON_NAME });
        await allowButton.waitFor({ state: "visible" });
        const answered = page.waitForResponse(isAnswerPost);
        await press("phone", allowButton);
        expect((await answered).status(), "从输入框第一次变成批准卡并非换卡，露面即点当场生效").toBeLessThan(300);
        expect(board.core.outcome("t2")).toEqual(YES_OUTCOME);
      }));
  });
});

type SwapCardKind = "approval" | "ask_user";

interface QueuedCardPairContext {
  readonly page: Page;
  readonly dock: Locator;
  readonly dockTestId: "approval-dock" | "ask-user-dock";
  readonly firstHook: QueuedHookCard;
  readonly secondHook: QueuedHookCard;
  readonly freshMark: string;
  readonly button: Locator;
  readonly answeredMatcher: Readonly<Record<string, unknown>>;
}

async function withQueuedCardPair(
  device: BoardDevice,
  cardKind: SwapCardKind,
  run: (ctx: QueuedCardPairContext) => Promise<void>,
): Promise<void> {
  if (cardKind === "approval") {
    const ai = newReleaseClaude(STAGE_PACK.call);
    await withSwapTestBoard([ai.spec], boardDist?.distDir ?? "", async (board) => {
      await pullUntil(board, ai.agentId);
      const firstHook = await registerQueuedHookCard(board, ai.agentId, {
        source: "hook",
        kind: "approval",
        approval: { toolName: "Bash", summary: "打包暂存产物", command: STAGE_PACK.mark, inputPreview: null, suggestions: [] },
      });
      const secondHook = await registerQueuedHookCard(board, ai.agentId, {
        source: "hook",
        kind: "approval",
        approval: { toolName: "Bash", summary: "推上线上环境", command: PROD_SHIP.mark, inputPreview: null, suggestions: [] },
      });
      await withSwapBoardPage(board.server, device, async (page) => {
        const dock = await openDockOnOldCard(page, device, ai, "approval-dock", STAGE_PACK.mark);
        await run({
          page,
          dock,
          dockTestId: "approval-dock",
          firstHook,
          secondHook,
          freshMark: PROD_SHIP.mark,
          button: dock.getByRole("button", { name: ALLOW_BUTTON_NAME }),
          answeredMatcher: { status: "answered", answer: { kind: "approval", decision: "allow" } },
        });
      });
    });
    return;
  }

  const ai = newReleaseClaude(CLEAN_CACHE_CHOICE.call);
  const neighbour = new HandStartedClaude({ address: "t3", name: "claude-helper", pid: 159_202 }, STAGE_PACK.call);
  await withSwapTestBoard([ai.spec, neighbour.spec], boardDist?.distDir ?? "", async (board) => {
    await pullUntil(board, ai.agentId);
    const firstHook = await registerQueuedHookCard(board, ai.agentId, makeHookChoicePayload(CLEAN_CACHE_CHOICE.mark));
    const secondHook = await registerQueuedHookCard(board, ai.agentId, makeHookChoicePayload(SHIP_PROD_CHOICE.mark));
    const alertPath = buildAlertNavigationUrl({ agentId: ai.agentId, focus: "waiting", questionId: secondHook.id });

    await withSwapBoardPage(board.server, device, async (page) => {
      const secondDock = page.getByTestId("ask-user-dock");
      await secondDock.getByText(SHIP_PROD_CHOICE.mark).first().waitFor({ state: "visible" });
      await press(device, secondDock.getByText(GO_LABEL, { exact: true }));
      await secondDock.locator('[data-selected="true"]').first().waitFor({ state: "visible" });

      await openSwapConversation(page, device, neighbour.agentId, neighbour.spec.name);
      const dock = await openDockOnOldCard(page, device, ai, "ask-user-dock", CLEAN_CACHE_CHOICE.mark);
      await press(device, dock.getByText(GO_LABEL, { exact: true }));
      await dock.locator('[data-selected="true"]').first().waitFor({ state: "visible" });
      await run({
        page,
        dock,
        dockTestId: "ask-user-dock",
        firstHook,
        secondHook,
        freshMark: SHIP_PROD_CHOICE.mark,
        button: dock.getByRole("button", { name: SUBMIT_BUTTON_NAME, exact: true }),
        answeredMatcher: { status: "answered" },
      });
    }, alertPath);
  });
}

const CONTROLLED_TIMING_CASES: readonly { readonly cardKind: SwapCardKind; readonly device: BoardDevice }[] = [
  { cardKind: "approval", device: "phone" },
  { cardKind: "approval", device: "desktop" },
  { cardKind: "ask_user", device: "phone" },
  { cardKind: "ask_user", device: "desktop" },
];

function makeWorkingSpec(address: string, name: string, pid: number): FakeAiSpec {
  return {
    address,
    name,
    pid,
    status: { state: "working", app: "claude-code", msg: "Running" },
    statusMs: Date.parse("2026-12-18T08:02:00.000Z"),
    conversation: [],
    screen: { kind: "text", text: "✻ Running… (esc to interrupt)" },
  };
}

describe("第 7 条（受控时序，永远成立的话）：底部问题卡无论是刚从上一张直接换上来还是答完隔了任意久才取回下一张，500ms 保护期都从新卡真正画出来算，画出来 500ms 以内第二下不许发出新卡作答请求，画出来 500ms 后再点生效", () => {
  it.each(CONTROLLED_TIMING_CASES)(
    "场景①（$cardKind / $device）：换卡后主线程卡 650ms 才画出新卡，画出来马上点第二下不许发出作答请求",
    async ({ cardKind, device }) => {
      await retryWithSwapDeadline(`场景①（${cardKind} / ${device}）`, async (onMeasured) => {
        await withQueuedCardPair(device, cardKind, async (ctx) => {
          await armPrePaintStallOnMarker(ctx.page, ctx.dockTestId, ctx.freshMark, 650);
          const swap = await doublePressAcrossCardSwap({
            page: ctx.page,
            device,
            firstButton: ctx.button,
            freshCardMarker: ctx.dock.getByText(ctx.freshMark).first(),
            freshButton: ctx.button,
          });
          if (!onMeasured(swap)) return;
          const timing = formatSwapTiming(swap);
          expect(swap.firstStatus, `第一张卡正常作答（${timing}）`).toBeLessThan(300);
          expect(await ctx.firstHook.waitOutcome()).toMatchObject(ctx.answeredMatcher);
          expect(swap.secondAnswerStatuses, `卡顿 650ms 画出来后立刻落下的第二下不许发出请求（${timing}）`).toEqual([]);
          expect(await ctx.secondHook.isPending(), `第二张卡在后台仍处于待答（${timing}）`).toBe(true);
          expect(await ctx.dock.getByText(ctx.freshMark).first().isVisible(), `第二张卡仍在屏幕上（${timing}）`).toBe(true);
        });
      });
    },
  );

  it.each(["phone", "desktop"] as const)(
    "场景②（approval / %s）：无观察卡干扰下答完第一张进入无卡态满 1200ms 再取回第二张，新卡一画出来马上点第二下不许发出作答请求",
    async (device) => {
      await retryWithSwapDeadline(`场景②（approval / ${device}）`, async (onMeasured) => {
        const aiSpec = makeWorkingSpec("t2", "claude-release", 159_201);
        const agentId = "m1:t2";
        await withSwapTestBoard([aiSpec], boardDist?.distDir ?? "", async (board) => {
          const firstHook = await registerQueuedHookCard(board, agentId, {
            source: "hook",
            kind: "approval",
            approval: { toolName: "Bash", summary: "打包暂存产物", command: STAGE_PACK.mark, inputPreview: null, suggestions: [] },
          });
          await withSwapBoardPage(board.server, device, async (page) => {
            const view = await openSwapConversation(page, device, agentId, aiSpec.name);
            const dock = view.getByTestId("approval-dock");
            await dock.getByText(STAGE_PACK.mark).first().waitFor({ state: "visible" });
            const allowButton = dock.getByRole("button", { name: ALLOW_BUTTON_NAME });
            const holder: { card: QueuedHookCard | null } = { card: null };
            const swap = await doublePressAcrossDetachedGap({
              page,
              device,
              dock,
              firstButton: allowButton,
              freshCardMarker: dock.getByText(PROD_SHIP.mark).first(),
              freshButton: allowButton,
              onDetached: async (dockHiddenAtMs) => {
                await view.getByTestId("message-composer").waitFor({ state: "visible" });
                await waitPastReadPause(page, dockHiddenAtMs, 1_200);
                holder.card = await registerQueuedHookCard(board, agentId, {
                  source: "hook",
                  kind: "approval",
                  approval: { toolName: "Bash", summary: "推上线上环境", command: PROD_SHIP.mark, inputPreview: null, suggestions: [] },
                });
              },
            });
            if (!onMeasured(swap)) return;
            const timing = `${formatSwapTiming(swap)}, detachedDurationMs=${swap.detachedDurationMs.toFixed(1)}ms`;
            expect(swap.firstStatus, `第一张卡正常作答（${timing}）`).toBeLessThan(300);
            expect(await firstHook.waitOutcome()).toMatchObject({ status: "answered", answer: { kind: "approval", decision: "allow" } });
            expect(swap.detachedDurationMs, `无卡态持续至少 1100ms（${timing}）`).toBeGreaterThanOrEqual(1_100);
            expect(swap.secondAnswerStatuses, `无卡超过 1s 后取回的新卡一出现立刻点不许发出请求（${timing}）`).toEqual([]);
            expect(holder.card, `第二张卡已注册（${timing}）`).not.toBeNull();
            expect(await holder.card?.isPending(), `第二张卡在后台仍处于待答（${timing}）`).toBe(true);
            expect(await dock.getByText(PROD_SHIP.mark).first().isVisible(), `第二张卡仍在屏幕上（${timing}）`).toBe(true);
          });
        });
      });
    },
  );

  it.each(["phone", "desktop"] as const)(
    "场景②（ask_user / %s）：无观察卡干扰下答完第一张进入无卡态满 1200ms 再取回第二张，新卡一画出来立刻点选项不许被选中",
    async (device) => {
      await retryWithSwapDeadline(`场景②（ask_user / ${device}）`, async (onMeasured) => {
        const aiSpec = makeWorkingSpec("t2", "claude-release", 159_201);
        const agentId = "m1:t2";
        await withSwapTestBoard([aiSpec], boardDist?.distDir ?? "", async (board) => {
          const firstHook = await registerQueuedHookCard(board, agentId, makeHookChoicePayload(CLEAN_CACHE_CHOICE.mark));
          await withSwapBoardPage(board.server, device, async (page) => {
            const view = await openSwapConversation(page, device, agentId, aiSpec.name);
            const dock = view.getByTestId("ask-user-dock");
            await dock.getByText(CLEAN_CACHE_CHOICE.mark).first().waitFor({ state: "visible" });
            await press(device, dock.getByText(GO_LABEL, { exact: true }));
            await dock.locator('[data-selected="true"]').first().waitFor({ state: "visible" });

            const submitButton = dock.getByRole("button", { name: SUBMIT_BUTTON_NAME, exact: true });
            const recorder = await armSwapTimingRecorder(page);
            try {
              const firstAnswer = page.waitForResponse(isAnswerPost);
              await press(device, submitButton);
              const firstStatus = (await firstAnswer).status();
              await dock.waitFor({ state: "detached" });
              await view.getByTestId("message-composer").waitFor({ state: "visible" });
              const dockHiddenAtMs = await page.evaluate(() => performance.now());
              await waitPastReadPause(page, dockHiddenAtMs, 1_200);
              const secondHook = await registerQueuedHookCard(board, agentId, makeHookChoicePayload(SHIP_PROD_CHOICE.mark));

              const option = dock.getByText(GO_LABEL, { exact: true });
              await option.waitFor({ state: "visible" });
              const optionBox = await option.boundingBox();
              if (optionBox === null) throw new Error("second ask_user option has no visible bounding box");
              const optionPoint: ScreenPoint = { x: optionBox.x + optionBox.width / 2, y: optionBox.y + optionBox.height / 2 };
              const freshCardPaintedAtMs = await waitForFreshCardPainted(
                page,
                dock.getByText(SHIP_PROD_CHOICE.mark).first(),
                optionPoint,
                option,
                recorder,
              );
              const detachedDurationMs = freshCardPaintedAtMs - dockHiddenAtMs;
              const secondPressedAtMs = await pressSecondWithRecordedTime(page, device, optionPoint, 1, recorder);
              if (!onMeasured({ freshCardPaintedAtMs, secondPressedAtMs })) return;

              const timing = `${formatSwapTiming({ freshCardPaintedAtMs, secondPressedAtMs })}, detachedDurationMs=${detachedDurationMs.toFixed(1)}ms`;
              expect(firstStatus, `第一张卡正常作答（${timing}）`).toBeLessThan(300);
              expect(await firstHook.waitOutcome()).toMatchObject({ status: "answered" });
              expect(detachedDurationMs, `无卡态持续至少 1100ms（${timing}）`).toBeGreaterThanOrEqual(1_100);
              expect(await dock.locator('[data-selected="true"]').count(), `无卡超过 1s 后取回的新卡一出现立刻点选项不许选中（${timing}）`).toBe(0);
              expect(await secondHook.isPending(), `第二张卡在后台仍处于待答（${timing}）`).toBe(true);
              expect(await dock.getByText(SHIP_PROD_CHOICE.mark).first().isVisible(), `第二张卡仍在屏幕上（${timing}）`).toBe(true);
            } finally {
              await recorder.dispose();
            }
          });
        });
      });
    },
  );

  it.each(CONTROLLED_TIMING_CASES)(
    "场景③（$cardKind / $device）：新卡真正画出来 600ms 以后再点同一位置，作答请求正常发出并被后台收下",
    async ({ cardKind, device }) => {
      await withQueuedCardPair(device, cardKind, async (ctx) => {
        const box = await ctx.button.boundingBox();
        if (box === null) throw new Error("first card button has no visible bounding box");
        const point: ScreenPoint = { x: box.x + box.width / 2, y: box.y + box.height / 2 };

        const firstAnswer = ctx.page.waitForResponse(isAnswerPost);
        await pressAtPoint(ctx.page, device, point, 1);
        expect((await firstAnswer).status(), "第一张卡正常作答").toBeLessThan(300);
        expect(await ctx.firstHook.waitOutcome()).toMatchObject(ctx.answeredMatcher);

        const freshCardPaintedAtMs = await waitForFreshCardPainted(
          ctx.page,
          ctx.dock.getByText(ctx.freshMark).first(),
          point,
          ctx.button,
        );
        await waitPastReadPause(ctx.page, freshCardPaintedAtMs, 600);
        const secondPressedAtMs = await ctx.page.evaluate(() => performance.now());
        process.stdout.write(`[swap-timing] 场景③（${cardKind} / ${device}）: ${formatSwapTiming({ freshCardPaintedAtMs, secondPressedAtMs })}\n`);
        expect(await pressPointAndWaitAnswer(ctx.page, device, point), "画出来 600ms 后再点，后台收下").toBeLessThan(300);
        expect(await ctx.secondHook.waitOutcome()).toMatchObject(ctx.answeredMatcher);
      });
    },
  );

  it.each(["看见新卡以后", "手指按下以前"] as const)(
    "量得准（approval / phone）：测试自己在%s耽搁了 700ms，量出来的间隔要把这 700ms 算进去，不许报成没耽搁",
    async (stalledAt) => {
      await withQueuedCardPair("phone", "approval", async (ctx) => {
        const stall = async (): Promise<void> => {
          await waitPastReadPause(ctx.page, await ctx.page.evaluate(() => performance.now()), 700);
        };
        const freshCardMarker = ctx.dock.getByText(ctx.freshMark).first();
        if (stalledAt === "看见新卡以后") {
          const waitFor = freshCardMarker.waitFor.bind(freshCardMarker);
          vi.spyOn(freshCardMarker, "waitFor").mockImplementation(async (options) => {
            await waitFor(options);
            await stall();
          });
        } else {
          const { touchscreen } = ctx.page;
          const tap = touchscreen.tap.bind(touchscreen);
          let taps = 0;
          vi.spyOn(touchscreen, "tap").mockImplementation(async (x, y) => {
            taps += 1;
            if (taps > 1) await stall();
            await tap(x, y);
          });
        }
        const swap = await doublePressAcrossCardSwap({
          page: ctx.page,
          device: "phone",
          firstButton: ctx.button,
          freshCardMarker,
          freshButton: ctx.button,
        });
        expect(swap.secondPressedAtMs - swap.freshCardPaintedAtMs, formatSwapTiming(swap)).toBeGreaterThanOrEqual(600);
      });
    },
  );
});
