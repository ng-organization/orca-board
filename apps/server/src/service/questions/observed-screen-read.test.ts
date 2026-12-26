// #1588 看板拉题的读屏：到点先走的要记着补通知，存着的晚到画面只在又到点时顶上。
import { AgentIdSchema, MachineCodeSchema, TerminalIdSchema } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReadTerminalScreenResult } from "../board-service.ts";
import { ObservedSlowScreenReads } from "./observed-screen-read.ts";

const LEFT_AFTER_MS = 500;
const AGENT = AgentIdSchema.parse("m1:t2");
const TERMINAL = TerminalIdSchema.parse("m1:t2");

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function screen(content: string): ReadTerminalScreenResult {
  return {
    ok: true,
    output: { terminalId: TERMINAL, serverTime: "2026-12-18T08:00:00.000Z", cols: 80, rows: 24, content, incomplete: false, incompleteReason: null },
  };
}

/** 每次拉题起的读屏都停在手里，`answer(n, …)` 让第 n 次（从 0 数）读到画面。 */
function pulls() {
  const waiting: ((result: ReadTerminalScreenResult) => void)[] = [];
  const reads = new ObservedSlowScreenReads();
  const noticed = vi.fn<() => void>();
  const boardService = {
    readTerminalScreen: () => new Promise<ReadTerminalScreenResult>((resolve) => { waiting.push(resolve); }),
  };
  return {
    reads,
    noticed,
    pull: (): Promise<string | null> => reads
      .read({ boardService, terminalId: TERMINAL, lines: undefined, ctx: { agentId: AGENT, stopToken: "stop", isCurrentStop: () => true, onLateReady: noticed } })
      .then((result) => (result?.ok === true ? result.output.content : null)),
    /** 第 `nth` 次读屏 10 秒没人答，断了：真后台这时给的就是「连不上」，不是抛错。 */
    lose: async (nth: number): Promise<void> => {
      waiting[nth]?.({ ok: false, code: "MACHINE_UNREACHABLE", machineCode: MachineCodeSchema.parse("m1") });
      await vi.advanceTimersByTimeAsync(0);
    },
    answer: async (nth: number, content: string): Promise<void> => {
      waiting[nth]?.(screen(content));
      await vi.advanceTimersByTimeAsync(0);
    },
  };
}

it("两次拉题重叠，先走的那次没等到、后来的按时读到了：照样要补通知", async () => {
  const board = pulls();
  const first = board.pull();
  await vi.advanceTimersByTimeAsync(300);
  const second = board.pull();
  await vi.advanceTimersByTimeAsync(LEFT_AFTER_MS - 300);
  expect(await first).toBeNull();

  await board.answer(0, "half");
  await board.answer(1, "whole");
  expect(await second).toBe("whole");
  expect(board.noticed).toHaveBeenCalledTimes(1);
});

it("晚到的画面只顶一次又到点的拉题；之后按时读到过，再到点就不能拿它出来", async () => {
  const board = pulls();
  const first = board.pull();
  await vi.advanceTimersByTimeAsync(LEFT_AFTER_MS);
  expect(await first).toBeNull();
  await board.answer(0, "old");

  const second = board.pull();
  await vi.advanceTimersByTimeAsync(LEFT_AFTER_MS);
  expect(await second).toBe("old");
  await board.answer(1, "old");
  expect(board.noticed).toHaveBeenCalledTimes(1);

  const third = board.pull();
  await board.answer(2, "new");
  expect(await third).toBe("new");
  const fourth = board.pull();
  await vi.advanceTimersByTimeAsync(LEFT_AFTER_MS);
  expect(await fourth).toBeNull();
});

it("存着的画面作废了，欠着的通知还在：慢的那次读到了照样通知", async () => {
  const board = pulls();
  const first = board.pull();
  await vi.advanceTimersByTimeAsync(LEFT_AFTER_MS);
  expect(await first).toBeNull();
  board.reads.dropReady(AGENT);
  await board.answer(0, "whole");
  expect(board.noticed).toHaveBeenCalledTimes(1);
});

it("这一题了结以后：存着的画面不再拿出来，还在读的那次读到了也不通知", async () => {
  const board = pulls();
  const first = board.pull();
  await vi.advanceTimersByTimeAsync(LEFT_AFTER_MS);
  expect(await first).toBeNull();
  board.reads.forgetAgent(AGENT);
  await board.answer(0, "answered");
  expect(board.noticed).not.toHaveBeenCalled();
});

it("没等到就走了的那次读屏最后断了：也要通知看板再拉一次，卡不能就此停在「没读到」", async () => {
  const board = pulls();
  const first = board.pull();
  await vi.advanceTimersByTimeAsync(LEFT_AFTER_MS);
  expect(await first).toBeNull();
  expect(await board.pull()).toBeNull();
  expect(board.noticed).not.toHaveBeenCalled();

  await board.lose(0);
  expect(board.noticed).toHaveBeenCalledTimes(1);
  const next = board.pull();
  await board.answer(1, "whole");
  expect(await next).toBe("whole");
});

it("到点之前这一题就了结了的那次读屏，以后到点、读到都不算数，也不影响后一次", async () => {
  const board = pulls();
  const first = board.pull();
  await vi.advanceTimersByTimeAsync(100);
  board.reads.forgetAgent(AGENT);
  await vi.advanceTimersByTimeAsync(50);
  const second = board.pull();
  // 头一次已经到点走了，后一次还在肯等的时间里。
  await vi.advanceTimersByTimeAsync(LEFT_AFTER_MS - 100);
  await board.answer(1, "next");
  expect(await second).toBe("next");
  await board.answer(0, "answered");
  expect(await first).toBeNull();
  expect(board.noticed).not.toHaveBeenCalled();

  const third = board.pull();
  await vi.advanceTimersByTimeAsync(LEFT_AFTER_MS);
  expect(await third).toBeNull();
});

it("没等到就走了的那次读屏最后报错了：照样通知看板一次", async () => {
  const reads = new ObservedSlowScreenReads();
  const noticed = vi.fn<() => void>();
  const { promise, reject } = Promise.withResolvers<ReadTerminalScreenResult>();
  const pull = reads.read({
    boardService: { readTerminalScreen: () => promise }, terminalId: TERMINAL, lines: undefined,
    ctx: { agentId: AGENT, stopToken: "stop", isCurrentStop: () => true, onLateReady: noticed },
  });
  await vi.advanceTimersByTimeAsync(LEFT_AFTER_MS);
  expect(await pull).toBeNull();
  reject(new Error("connection closed"));
  await vi.advanceTimersByTimeAsync(0);
  expect(noticed).toHaveBeenCalledTimes(1);
});

it("停服以后，停服前起的和停服后起的读屏都不通知", async () => {
  const board = pulls();
  const before = board.pull();
  board.reads.close();
  const after = board.pull();
  await vi.advanceTimersByTimeAsync(LEFT_AFTER_MS);
  expect(await Promise.all([before, after])).toEqual([null, null]);
  await board.answer(0, "late");
  await board.lose(1);
  expect(board.noticed).not.toHaveBeenCalled();
});

it("后起的那次已经读到了，先走的那次才晚到：照样通知看板，旧画面不存下来", async () => {
  const board = pulls();
  const first = board.pull();
  await vi.advanceTimersByTimeAsync(300);
  const second = board.pull();
  await board.answer(1, "new");
  expect(await second).toBe("new");
  await vi.advanceTimersByTimeAsync(LEFT_AFTER_MS - 300);
  expect(await first).toBeNull();
  await board.answer(0, "old");
  expect(board.noticed).toHaveBeenCalledTimes(1);

  const third = board.pull();
  await vi.advanceTimersByTimeAsync(LEFT_AFTER_MS);
  expect(await third).toBeNull();
});
