// #1588 几处同时要读同一个终端的画面（两台设备拉题、推送提醒找题号、点选项）：谁先到、谁后到都不能把别人拖住，也不能让旧画面压住新画面。
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { API_PREFIX, AgentIdSchema, CONTRACT_VERSION, CONTRACT_VERSION_HEADER } from "@orca-board/contract";
import { withObservedBoard, type ObservedBoard } from "../board-observed-question-keys-test-fixture.ts";
import { SseProbe, runDeviceRevokeCleanups } from "../device-revoke-test-fixture.ts";
import {
  HandStartedClaude, answerAs, askCall, bashCall, pullAllCards, pullCard, pullUntil, type ShownCard,
} from "../testing/stale-question-card-test-fixture.ts";
import { answerHalfPaintedAfter, answerReadsAfter, answerWholeSlowlyAfterHalf } from "./question-slow-screen-test-fixture.ts";

const SLOW_MS = 700;
const PULL_LIMIT_MS = 1_000;
/** 丢了的读屏 10 秒才断；别处的读屏不许跟着它等。 */
const NOT_HELD_BACK_MS = 2_000;
const BUILD = bashCall("toolu_build", "pnpm run build", "构建整个工作区");
const DEPLOY = bashCall("toolu_deploy", "pnpm run deploy", "发布到测试环境");
const BUILD_AGAIN = bashCall("toolu_build_again", "pnpm run build", "再构建一遍");
const askToGoOn = (toolUseId: string, question: string): ReturnType<typeof askCall> =>
  askCall(toolUseId, { intro: "下一步需要确认。", header: "清理缓存", question, options: [{ label: "先停下", description: "什么都不做" }, { label: "继续", description: "只清本机缓存" }] });

afterEach(runDeviceRevokeCleanups);

const WatchdogReadParamsSchema = z.object({ terminal: z.string(), lines: z.number().optional() });

function isReadForAi(terminal: string, ai: HandStartedClaude): boolean {
  return terminal === ai.spec.address || terminal === ai.spec.name || terminal.endsWith(`/${ai.spec.address}`);
}

/**
 * 后台停顿巡检在服务启动时会立刻异步读各终端末尾 60 行（不走读屏通道，也不经过 boardService），
 * 并按配置定时再读。这里先拦住后续定时轮，再等启动那一轮打到假终端（同步回完），
 * 避免它晚到后混进 answerReadsAfter / answerWholeSlowlyAfterHalf 的计数里。
 */
async function settleStartupWatchdog(board: ObservedBoard, ais: readonly HandStartedClaude[]): Promise<void> {
  const judge = board.server.serviceParts.boardStallJudgementService;
  if (judge !== undefined) {
    vi.spyOn(judge, "runRound").mockResolvedValue();
  }
  await vi.waitFor(() => {
    const calls = board.herdr.getCalls();
    for (const ai of ais) {
      const seen = calls.some((call) => {
        if (call.method !== "terminal.read") return false;
        const parsed = WatchdogReadParamsSchema.safeParse(call.params);
        return parsed.success && parsed.data.lines === 60 && isReadForAi(parsed.data.terminal, ai);
      });
      if (!seen) throw new Error(`startup stall check has not read ${ai.spec.address} yet`);
    }
  }, { timeout: 3_000, interval: 10 });
}

/** 等到这个 AI 的卡能点、且本次拉题发起的读屏都已落定，不把在路上的慢读屏和缓存留到后面步骤。 */
async function pullUntilSettled(board: ObservedBoard, agentId: string): Promise<ShownCard> {
  const orig = board.server.boardService.readTerminalScreen.bind(board.server.boardService);
  const inFlight = new Map<number, Promise<unknown>>();
  let nextId = 0;
  const spy = vi.spyOn(board.server.boardService, "readTerminalScreen").mockImplementation((...args) => {
    nextId += 1;
    const id = nextId;
    const tracked = orig(...args).finally(() => { inFlight.delete(id); });
    inFlight.set(id, tracked);
    return tracked;
  });
  try {
    return await vi.waitFor(async () => {
      if (inFlight.size > 0) {
        await Promise.allSettled([...inFlight.values()]);
        throw new Error("waiting for previous screen read to settle");
      }
      const card = await pullCard(board, agentId);
      if (inFlight.size > 0) {
        await Promise.allSettled([...inFlight.values()]);
        throw new Error("last pull left a screen read in flight");
      }
      if (card === null || !card.answerableOnBoard) {
        throw new Error(`the wanted card is not listed yet: ${JSON.stringify(card)}`);
      }
      return card;
    }, { timeout: 3_000, interval: 20 });
  } finally {
    spy.mockRestore();
  }
}

/** 等到这些 AI 的卡都能点了再往下走：同时等完后台启动巡检和本次拉题的读屏，不把旧读屏或缓存带进后续断言。 */
async function readyToPress(board: ObservedBoard, ais: readonly HandStartedClaude[]): Promise<readonly ShownCard[]> {
  for (const ai of ais) {
    await ai.stopNoticed(board);
  }
  await settleStartupWatchdog(board, ais);
  const cards: ShownCard[] = [];
  for (const ai of ais) {
    cards.push(await pullUntilSettled(board, ai.agentId));
  }
  return cards;
}

async function readyCard(board: ObservedBoard, ai: HandStartedClaude): Promise<ShownCard> {
  const [card] = await readyToPress(board, [ai]);
  if (card === undefined) throw new Error(`no card settled for ${ai.agentId}`);
  return card;
}

interface TimedPull {
  readonly inTime: boolean;
  readonly answerable: readonly (string | null)[];
}

async function timedPull(board: ObservedBoard): Promise<TimedPull> {
  const startedAt = performance.now();
  const cards = await pullAllCards(board);
  return {
    inTime: performance.now() - startedAt < PULL_LIMIT_MS,
    answerable: cards.filter((card) => card.answerableOnBoard).map((card) => card.agentId),
  };
}

/** 一块开着的看板：先拉一次题，以后听到后台说题变了才再拉。 */
async function openBoard(board: ObservedBoard): Promise<{ readonly refresh: () => Promise<readonly ShownCard[]>; readonly notices: () => number }> {
  const events = new SseProbe(board.server.baseUrl, "/events", board.boardToken);
  await events.waitFor(() => events.rawText.length > 0, 3_000, "first event");
  const notices = (): number => events.rawText.split("questions_changed").length - 1;
  let pulledAt = -1;
  let shown: readonly ShownCard[] = [];
  return {
    notices,
    refresh: async () => {
      const heard = notices();
      if (heard > pulledAt) {
        pulledAt = heard;
        shown = await pullAllCards(board);
      }
      return shown;
    },
  };
}

it("一个 AI 卡住时，两台设备前后脚拉题：两边都要在 1 秒内拿到别的 AI 的题", async () => {
  const stuck = new HandStartedClaude({ address: "t2", name: "claude-stuck", pid: 160_031, recorded: false }, BUILD);
  const healthy = new HandStartedClaude({ address: "t3", name: "claude-healthy", pid: 160_032, recorded: false }, DEPLOY);
  await withObservedBoard([stuck.spec, healthy.spec], "", async (board) => {
    await readyToPress(board, [stuck, healthy]);
    const reads = answerReadsAfter(board, [stuck, healthy], ({ ai }) => (ai === healthy ? 0 : null));

    const phone = timedPull(board);
    await vi.waitFor(() => { expect(reads()).toBe(2); }, { timeout: 400, interval: 5 });
    const laptop = timedPull(board);
    const expected = { inTime: true, answerable: [healthy.agentId] };
    expect(await Promise.all([phone, laptop])).toEqual([expected, expected]);
  });
});

it("一个 AI 卡住时，看板拉题赶上推送提醒在找它的题号：拉题照样在 1 秒内拿到别的 AI 的题", async () => {
  const stuck = new HandStartedClaude({ address: "t2", name: "claude-stuck", pid: 160_033, recorded: false }, BUILD);
  const healthy = new HandStartedClaude({ address: "t3", name: "claude-healthy", pid: 160_034, recorded: false }, DEPLOY);
  await withObservedBoard([stuck.spec, healthy.spec], "", async (board) => {
    await readyToPress(board, [stuck, healthy]);
    const reads = answerReadsAfter(board, [stuck, healthy], ({ ai }) => (ai === healthy ? 0 : null));

    const pull = timedPull(board);
    await vi.waitFor(() => { expect(reads()).toBe(2); }, { timeout: 400, interval: 5 });
    // 这次读屏一直不答，不等它；测试结束后台关掉时它自己会断。
    const lookedUp = vi.fn<(outcome: unknown) => void>();
    board.server.questionService.readPendingQuestionIdForAgent(AgentIdSchema.parse(stuck.agentId)).then(lookedUp, lookedUp);
    expect(await pull).toEqual({ inTime: true, answerable: [healthy.agentId] });
  });
});

it("推送提醒找题号时没有别的 AI 在等它：终端答得慢，也要等到题号，不能过半秒就当没有", async () => {
  const ai = new HandStartedClaude({ address: "t2", name: "claude-slow", pid: 160_035, recorded: false }, BUILD);
  await withObservedBoard([ai.spec], "", async (board) => {
    await readyToPress(board, [ai]);
    answerReadsAfter(board, [ai], () => SLOW_MS);
    const questionId = await board.server.questionService.readPendingQuestionIdForAgent(AgentIdSchema.parse(ai.agentId));
    expect(questionId).not.toBeNull();
    expect((await pullUntil(board, ai.agentId)).id).toBe(questionId);
  });
});

it("慢的那次读到半截画面、之后都读得到整张：看板照着通知拉题要能点，通知也不能空转", async () => {
  const ai = new HandStartedClaude({ address: "t2", name: "claude-half", pid: 160_036, recorded: false }, BUILD);
  await withObservedBoard([ai.spec], "", async (board) => {
    await readyToPress(board, [ai]);
    answerHalfPaintedAfter(board, ai, SLOW_MS);
    const page = await openBoard(board);
    await vi.waitFor(async () => {
      expect((await page.refresh()).map((card) => card.answerableOnBoard)).toEqual([true]);
    }, { timeout: 3_000, interval: 20 });
    expect(page.notices()).toBeLessThanOrEqual(3);
  });
});

it("只有一次读屏丢了、终端别的都正常：点「拒绝」不能跟着等那一次，更不能报没按成", async () => {
  const ai = new HandStartedClaude({ address: "t2", name: "claude-lost", pid: 160_037, recorded: false }, BUILD);
  await withObservedBoard([ai.spec], "", async (board) => {
    const card = await readyCard(board, ai);
    const reads = answerReadsAfter(board, [ai], ({ nth }) => (nth === 1 ? null : 0));
    const pull = pullAllCards(board);
    await vi.waitFor(() => { expect(reads()).toBe(1); }, { timeout: 400, interval: 5 });

    const reply = await answerAs(board, card, { kind: "approval", decision: "deny" });
    expect(reply.status, reply.text).toBe(200);
    expect(board.core.outcome(ai.spec.address)).toEqual({ index: 1, label: "No", freeText: false });
    await pull;
  });
});

it("终端一直慢过半秒：看板照着通知拉题最后要能点、点了算数，通知不空转", async () => {
  const ai = new HandStartedClaude({ address: "t2", name: "claude-always-slow", pid: 160_038, recorded: false }, BUILD);
  await withObservedBoard([ai.spec], "", async (board) => {
    await readyToPress(board, [ai]);
    answerReadsAfter(board, [ai], () => SLOW_MS);
    const page = await openBoard(board);
    const card = await vi.waitFor(async () => {
      const shown = (await page.refresh()).find((candidate) => candidate.answerableOnBoard);
      if (shown === undefined) throw new Error("the card cannot be answered yet");
      return shown;
    }, { timeout: 3_000, interval: 20 });
    expect(page.notices()).toBeLessThanOrEqual(2);

    const reply = await answerAs(board, card, { kind: "approval", decision: "deny" });
    expect(reply.status, reply.text).toBe(200);
    expect(board.core.outcome(ai.spec.address)).toEqual({ index: 1, label: "No", freeText: false });
  });
});

it("先见过没画完的批准框，下一次拉题的读屏又慢了一次：读到整张以后要通知看板，卡要能点", async () => {
  const ai = new HandStartedClaude({ address: "t2", name: "claude-half-then-slow", pid: 160_039, recorded: false }, BUILD);
  await withObservedBoard([ai.spec], "", async (board) => {
    await readyToPress(board, [ai]);
    answerWholeSlowlyAfterHalf(board, ai, SLOW_MS);
    expect((await pullCard(board, ai.agentId))?.approval?.["summary"]).toBe("unreadable");
    const page = await openBoard(board);
    await vi.waitFor(async () => {
      expect((await page.refresh()).map((card) => card.answerableOnBoard)).toEqual([true]);
    }, { timeout: 3_000, interval: 20 });
  });
});

async function viewTerminal(board: ObservedBoard, agentId: string): Promise<number> {
  const res = await fetch(`${board.server.baseUrl}${API_PREFIX}/terminals/${encodeURIComponent(agentId)}/screen?lines=0`, {
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${board.boardToken}` },
  });
  await res.text();
  return res.status;
}

const lookUpQuestion = (board: ObservedBoard, agentId: string): Promise<unknown> =>
  board.server.questionService.readPendingQuestionIdForAgent(AgentIdSchema.parse(agentId));

/** 等它的结果，等过头就当场报「被丢了的那次读屏拖住」，不拖到测试自己超时。 */
async function notHeldBack<T>(work: Promise<T>): Promise<T> {
  const settled = vi.fn<() => void>();
  work.then(settled, settled);
  await vi.waitFor(() => { expect(settled, "被丢了的那次读屏拖住了").toHaveBeenCalled(); }, { timeout: NOT_HELD_BACK_MS, interval: 10 });
  return work;
}

/** 从现在起，这个终端头一次读屏丢了、永远不答，别的都正常；`read` 就是撞上它的那次。 */
async function loseOneRead(board: ObservedBoard, ai: HandStartedClaude, read: (board: ObservedBoard, agentId: string) => Promise<unknown>): Promise<void> {
  const reads = answerReadsAfter(board, [ai], ({ nth }) => (nth === 1 ? null : 0));
  // 丢了的这次不等它；测试结束后台关掉时它自己会断。
  const ended = vi.fn<(outcome: unknown) => void>();
  read(board, ai.agentId).then(ended, ended);
  await vi.waitFor(() => { expect(reads()).toBe(1); }, { timeout: 1_000, interval: 5 });
}

it.each([
  { who: "看终端画面", read: viewTerminal, pid: 160_040 },
  { who: "推送提醒找题号", read: lookUpQuestion, pid: 160_041 },
])("$who：那次读屏丢了、终端别的都正常，点「拒绝」不能排在它后面等到报失败", async ({ read, pid }) => {
  const ai = new HandStartedClaude({ address: "t2", name: "claude-lost-other", pid, recorded: false }, BUILD);
  await withObservedBoard([ai.spec], "", async (board) => {
    const card = await readyCard(board, ai);
    await loseOneRead(board, ai, read);

    const reply = await notHeldBack(answerAs(board, card, { kind: "approval", decision: "deny" }));
    expect(reply.status, reply.text).toBe(200);
    expect(board.core.outcome(ai.spec.address)).toEqual({ index: 1, label: "No", freeText: false });
  });
});

it("推送提醒找题号的那次读屏丢了、终端别的都正常：看终端画面不能排在它后面等到报失败", async () => {
  const ai = new HandStartedClaude({ address: "t2", name: "claude-lost-view", pid: 160_042, recorded: false }, BUILD);
  await withObservedBoard([ai.spec], "", async (board) => {
    await readyToPress(board, [ai]);
    await loseOneRead(board, ai, lookUpQuestion);
    expect(await notHeldBack(viewTerminal(board, ai.agentId))).toBe(200);
  });
});

it("推送提醒找题号的那次读屏丢了、终端别的都正常：看板拉题照样拿到能点的卡", async () => {
  const ai = new HandStartedClaude({ address: "t2", name: "claude-lost-lookup-pull", pid: 160_046, recorded: false }, BUILD);
  await withObservedBoard([ai.spec], "", async (board) => {
    await readyToPress(board, [ai]);
    await loseOneRead(board, ai, lookUpQuestion);
    expect((await notHeldBack(pullCard(board, ai.agentId)))?.answerableOnBoard).toBe(true);
  });
});

it("人在终端里答掉一题、herdr-core 记的停下时间没变就到了下一题：再拉题不能还给答掉的那张", async () => {
  const ai = new HandStartedClaude({ address: "t2", name: "claude-next-by-hand", pid: 160_045, recorded: false }, BUILD);
  await withObservedBoard([ai.spec], "", async (board) => {
    await readyToPress(board, [ai]);
    answerReadsAfter(board, [ai], ({ nth }) => (nth === 1 ? SLOW_MS : 0));
    const screenReads = vi.spyOn(board.server.boardService, "readTerminalScreen");
    await pullAllCards(board);
    await screenReads.mock.results[0]?.value;

    ai.moveOn(board, BUILD_AGAIN, { silent: true });
    const next = await pullCard(board, ai.agentId);
    expect(next?.approval?.command ?? "").not.toContain("构建整个工作区");
  });
});

it.each([
  { when: "慢的那次读到以后才点", pressEarly: false, pid: 160_043 },
  { when: "慢的那次还没读到就点了", pressEarly: true, pid: 160_044 },
])("在看板上答掉一题、herdr-core 记的停下时间没变就到了下一题，$when：再拉题不能还给答掉的那张", async ({ pressEarly, pid }) => {
  const ai = new HandStartedClaude({ address: "t2", name: "claude-next-call", pid, recorded: false }, BUILD);
  await withObservedBoard([ai.spec], "", async (board) => {
    const card = await readyCard(board, ai);
    const reads = answerReadsAfter(board, [ai], ({ nth }) => (nth === 1 ? SLOW_MS : 0));
    const screenReads = vi.spyOn(board.server.boardService, "readTerminalScreen");
    const pull = pullAllCards(board);
    await vi.waitFor(() => { expect(reads()).toBe(1); }, { timeout: 1_000, interval: 5 });
    const slowRead: unknown = screenReads.mock.results[0]?.value;
    if (!pressEarly) await slowRead;

    const reply = await answerAs(board, card, { kind: "approval", decision: "deny" });
    expect(reply.status, reply.text).toBe(200);
    ai.moveOn(board, BUILD_AGAIN, { silent: true });
    await Promise.all([slowRead, pull]);
    const next = await pullCard(board, ai.agentId);
    expect(next?.answerableOnBoard).toBe(true);
    expect(next?.approval?.command).toContain("再构建一遍");
  });
});

it("终端一直慢过半秒、屏幕上又认不出能点的题：它要读两遍屏，别的 AI 的题也要在 1 秒内拉出来", async () => {
  const slow = new HandStartedClaude({ address: "t2", name: "claude-slow-unknown", pid: 160_047, recorded: false }, askToGoOn("toolu_choice", "可以继续吗？"));
  const healthy = new HandStartedClaude({ address: "t3", name: "claude-healthy", pid: 160_048, recorded: false }, DEPLOY);
  await withObservedBoard([slow.spec, healthy.spec], "", async (board) => {
    await readyToPress(board, [slow, healthy]);
    // 屏幕上的题跟它报的那道对不上：看板不给点，改拿屏幕文字给人看，为此要再读一遍。
    board.core.setScreen(slow.spec.address, askToGoOn("toolu_other", "要不要换一种清法？").screen);
    answerReadsAfter(board, [slow, healthy], ({ ai }) => (ai === healthy ? 0 : SLOW_MS));
    const screenReads = vi.spyOn(board.server.boardService, "readTerminalScreen");
    const pulls: TimedPull[] = [];
    for (let round = 0; round < 3; round += 1) {
      pulls.push(await timedPull(board));
      await Promise.all(screenReads.mock.results.map((read): unknown => read.value));
    }
    const expected = { inTime: true, answerable: [healthy.agentId] };
    expect(pulls).toEqual([expected, expected, expected]);
  });
});

it("推送提醒找题号的那次读屏丢了：没画完的批准框照样由后台重读，画完了马上通知看板，不排在它后面", async () => {
  const ai = new HandStartedClaude({ address: "t2", name: "claude-lost-lookup-half", pid: 160_049, recorded: false }, BUILD);
  await withObservedBoard([ai.spec], "", async (board) => {
    await readyToPress(board, [ai]);
    const page = await openBoard(board);
    await loseOneRead(board, ai, lookUpQuestion);
    answerWholeSlowlyAfterHalf(board, ai, 0);
    expect((await page.refresh()).map((card) => card.approval?.["summary"])).toEqual(["unreadable"]);
    await vi.waitFor(async () => {
      expect((await page.refresh()).map((card) => card.answerableOnBoard)).toEqual([true]);
    }, { timeout: 3_000, interval: 20 });
  });
});

it("准备阶段连续两次读屏都慢过半秒：不把遗留的读屏和缓存带进后续的丢读屏和半截画面测试", async () => {
  const ai = new HandStartedClaude({ address: "t7", name: "claude-slow-ready-half", pid: 160_050, recorded: false }, BUILD);
  await withObservedBoard([ai.spec], "", async (board) => {
    await ai.stopNoticed(board);
    await settleStartupWatchdog(board, [ai]);
    answerReadsAfter(board, [ai], ({ nth }) => (nth <= 2 ? SLOW_MS : 0));
    await pullUntilSettled(board, ai.agentId);
    const page = await openBoard(board);
    await loseOneRead(board, ai, lookUpQuestion);
    answerWholeSlowlyAfterHalf(board, ai, 0);
    expect((await page.refresh()).map((card) => card.approval?.["summary"])).toEqual(["unreadable"]);
    await vi.waitFor(async () => {
      expect((await page.refresh()).map((card) => card.answerableOnBoard)).toEqual([true]);
    }, { timeout: 3_000, interval: 20 });
  });
});

it("准备阶段有一次读屏过了半秒才回来、看板又晚一点才收到那次拉题的回应：卡住的 AI 不能拿准备阶段的旧画面当成能点", async () => {
  const stuck = new HandStartedClaude({ address: "t2", name: "claude-stuck", pid: 160_051, recorded: false }, BUILD);
  const healthy = new HandStartedClaude({ address: "t3", name: "claude-healthy", pid: 160_052, recorded: false }, DEPLOY);
  await withObservedBoard([stuck.spec, healthy.spec], "", async (board) => {
    for (const ai of [stuck, healthy]) await ai.stopNoticed(board);
    await settleStartupWatchdog(board, [stuck, healthy]);
    answerReadsAfter(board, [stuck, healthy], ({ ai, nth }) => (ai === stuck && nth === 2 ? SLOW_MS : 0));
    const { boardService } = board.server;
    const readScreen = boardService.readTerminalScreen.bind(boardService);
    const screenReads: Promise<unknown>[] = [];
    boardService.readTerminalScreen = (...args) => {
      const read = readScreen(...args);
      screenReads.push(read);
      return read;
    };
    const send = globalThis.fetch;
    const lateReplies = vi.spyOn(globalThis, "fetch").mockImplementation(async (...args) => {
      const reply = await send(...args);
      await Promise.allSettled(screenReads);
      return reply;
    });
    try {
      await readyToPress(board, [stuck, healthy]);
    } finally {
      lateReplies.mockRestore();
    }
    answerReadsAfter(board, [stuck, healthy], ({ ai }) => (ai === healthy ? 0 : null));
    expect(await timedPull(board)).toEqual({ inTime: true, answerable: [healthy.agentId] });
  });
});
