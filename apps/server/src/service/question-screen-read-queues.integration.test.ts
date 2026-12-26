// #1588 按键前复看有自己的读屏队；答成的题不再拿存着的画面顶；停服后不再通知；没读到画面的卡还带着 AI 问的话。
import { AgentIdSchema } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { withObservedBoard, type ObservedBoard } from "../board-observed-question-keys-test-fixture.ts";
import { runDeviceRevokeCleanups } from "../device-revoke-test-fixture.ts";
import {
  HandStartedClaude, answerAs, askCall, bashCall, pullCard, pullUntil, type AnswerReply, type ShownCard,
} from "../testing/stale-question-card-test-fixture.ts";
import { answerReadsAfter } from "./question-slow-screen-test-fixture.ts";

const SLOW_MS = 700;
const CHOICE = askCall("toolu_choice", {
  intro: "下一步需要确认。",
  header: "清理缓存",
  question: "可以继续吗？",
  options: [
    { label: "先停下", description: "什么都不做" },
    { label: "继续", description: "只清本机缓存" },
  ],
});

const BUILD = bashCall("toolu_build", "pnpm run build", "构建整个工作区");
const BUILD_AGAIN = bashCall("toolu_build_again", "pnpm run build", "再构建一遍");

afterEach(runDeviceRevokeCleanups);

/** 题只在屏幕上、对话记录里没有的选择题，点它之前后台要再读一次屏。 */
function choosingAi(name: string, pid: number): HandStartedClaude {
  return new HandStartedClaude({ address: "t2", name, pid, recorded: false }, CHOICE);
}

const pickContinue = (board: ObservedBoard, card: ShownCard): Promise<AnswerReply> =>
  answerAs(board, card, { kind: "ask_user", answers: [{ question: "可以继续吗？", selectedLabels: ["继续"] }] });

it("推送提醒找题号的那次读屏丢了：点选项前的复看不排在它后面", async () => {
  const ai = choosingAi("claude-choice-lost-lookup", 160_051);
  await withObservedBoard([ai.spec], "", async (board) => {
    await ai.stopNoticed(board);
    const card = await pullUntil(board, ai.agentId);
    const reads = answerReadsAfter(board, [ai], ({ nth }) => (nth === 1 ? null : 0));
    // 丢了的这次不等它；测试结束后台关掉时它自己会断。
    const ended = vi.fn<(outcome: unknown) => void>();
    board.server.questionService.readPendingQuestionIdForAgent(AgentIdSchema.parse(ai.agentId)).then(ended, ended);
    await vi.waitFor(() => { expect(reads()).toBe(1); }, { timeout: 1_000, interval: 5 });

    const startedAt = performance.now();
    const reply = await pickContinue(board, card);
    expect(reply.status, reply.text).toBe(200);
    expect(performance.now() - startedAt).toBeLessThan(1_500);
    expect(board.core.outcome(ai.spec.address)).toEqual({ index: 1, label: "继续", freeText: false });
  });
});

it("点选项前的复看自己丢了：等够复看的时限照样按下去，按键核对不排在它后面", async () => {
  const ai = choosingAi("claude-choice-lost-recheck", 160_052);
  await withObservedBoard([ai.spec], "", async (board) => {
    await ai.stopNoticed(board);
    const card = await pullUntil(board, ai.agentId);
    answerReadsAfter(board, [ai], ({ nth }) => (nth === 1 ? null : 0));
    const reply = await pickContinue(board, card);
    expect(reply.status, reply.text).toBe(200);
    expect(board.core.outcome(ai.spec.address)).toEqual({ index: 1, label: "继续", freeText: false });
  });
});

it("停服以后慢的那次读屏才读到：不再通知看板", async () => {
  const ai = choosingAi("claude-choice-closing", 160_053);
  await withObservedBoard([ai.spec], "", async (board) => {
    await ai.stopNoticed(board);
    await pullUntil(board, ai.agentId);
    answerReadsAfter(board, [ai], () => SLOW_MS);
    const screenReads = vi.spyOn(board.server.boardService, "readTerminalScreen");
    await pullCard(board, ai.agentId);
    const notices = vi.spyOn(board.server.boardService, "notifyQuestionsChanged");
    board.server.questionService.close();
    await screenReads.mock.results[0]?.value;
    expect(notices).not.toHaveBeenCalled();
  });
});

it("选择题的画面没读到：卡写明没读到，AI 问的话还带着", async () => {
  const ai = choosingAi("claude-choice-unread", 160_054);
  await withObservedBoard([ai.spec], "", async (board) => {
    await ai.stopNoticed(board);
    await pullUntil(board, ai.agentId);
    answerReadsAfter(board, [ai], () => null);
    expect((await pullCard(board, ai.agentId))?.approval).toMatchObject({
      summary: "screen-unavailable",
      inputPreview: "answer: 可以继续吗？ (先停下 · 继续)",
    });
  });
});

it("终端一直慢过半秒：看板上答掉一题、停下时间没变就到了下一题，再拉题不拿答掉那张的画面顶", async () => {
  const ai = new HandStartedClaude({ address: "t2", name: "claude-slow-next", pid: 160_055, recorded: false }, BUILD);
  await withObservedBoard([ai.spec], "", async (board) => {
    await ai.stopNoticed(board);
    await pullUntil(board, ai.agentId);
    answerReadsAfter(board, [ai], () => SLOW_MS);
    const card = await pullUntil(board, ai.agentId);
    const reply = await answerAs(board, card, { kind: "approval", decision: "deny" });
    expect(reply.status, reply.text).toBe(200);

    ai.moveOn(board, BUILD_AGAIN, { silent: true });
    const next = await pullCard(board, ai.agentId);
    expect(next?.approval?.command ?? null).toBeNull();
    expect(next?.answerableOnBoard).toBe(false);
  });
});
