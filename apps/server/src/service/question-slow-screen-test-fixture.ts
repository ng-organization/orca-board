// 假终端读屏答得慢：慢多久就是这里要模仿的行为，不是测试在干等。
import { vi } from "vitest";
import { z } from "zod";
import type { ObservedBoard } from "../board-observed-question-keys-test-fixture.ts";
import { pullAllCards, type HandStartedClaude, type ShownCard } from "../testing/stale-question-card-test-fixture.ts";

const WatchdogReadParamsSchema = z.object({ terminal: z.string(), lines: z.number().optional() });

function isReadForAi(terminal: string, ai: HandStartedClaude): boolean {
  return terminal === ai.spec.address || terminal === ai.spec.name || terminal.endsWith(`/${ai.spec.address}`);
}

export async function settleStartupWatchdog(board: ObservedBoard, ais: readonly HandStartedClaude[]): Promise<void> {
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
  const judge = board.server.serviceParts.boardStallJudgementService;
  if (judge !== undefined) {
    vi.spyOn(judge, "runRound").mockResolvedValue();
  }
}

async function pullAllUntilSettled(board: ObservedBoard, agentIds: readonly string[]): Promise<readonly ShownCard[]> {
  const origRead = board.server.boardService.readTerminalScreen.bind(board.server.boardService);
  const origList = board.server.questionService.listQuestions.bind(board.server.questionService);
  const inFlight = new Map<number, Promise<unknown>>();
  let nextId = 0;
  let listCalls = 0;
  let allListsSettled = true;
  const readSpy = vi.spyOn(board.server.boardService, "readTerminalScreen").mockImplementation((...args) => {
    nextId += 1;
    const id = nextId;
    const tracked = origRead(...args).finally(() => { inFlight.delete(id); });
    inFlight.set(id, tracked);
    return tracked;
  });
  const listSpy = vi.spyOn(board.server.questionService, "listQuestions").mockImplementation(async () => {
    listCalls += 1;
    const startedWithInFlight = inFlight.size > 0;
    const output = await origList();
    if (startedWithInFlight || inFlight.size > 0) allListsSettled = false;
    return output;
  });
  try {
    return await vi.waitFor(async () => {
      if (inFlight.size > 0) {
        await Promise.allSettled([...inFlight.values()]);
        throw new Error("waiting for previous screen read to settle");
      }
      listCalls = 0;
      allListsSettled = true;
      const shown = await pullAllCards(board);
      if (listCalls === 0 || !allListsSettled || inFlight.size > 0) {
        await Promise.allSettled([...inFlight.values()]);
        throw new Error("last pull left a screen read in flight");
      }
      const cards: ShownCard[] = [];
      for (const agentId of agentIds) {
        const card = shown.find((candidate) => candidate.agentId === agentId) ?? null;
        if (card === null || !card.answerableOnBoard) {
          throw new Error(`the wanted card is not listed yet: ${JSON.stringify(card)}`);
        }
        cards.push(card);
      }
      return cards;
    }, { timeout: 3_000, interval: 20 });
  } finally {
    listSpy.mockRestore();
    readSpy.mockRestore();
  }
}

export async function pullUntilSettled(board: ObservedBoard, agentId: string): Promise<ShownCard> {
  const [card] = await pullAllUntilSettled(board, [agentId]);
  if (card === undefined) throw new Error(`no card settled for ${agentId}`);
  return card;
}

export async function readyToPress(board: ObservedBoard, ais: readonly HandStartedClaude[]): Promise<readonly ShownCard[]> {
  for (const ai of ais) {
    await ai.stopNoticed(board);
  }
  await settleStartupWatchdog(board, ais);
  return pullAllUntilSettled(board, ais.map((ai) => ai.agentId));
}

export async function readyCard(board: ObservedBoard, ai: HandStartedClaude): Promise<ShownCard> {
  const [card] = await readyToPress(board, [ai]);
  if (card === undefined) throw new Error(`no card settled for ${ai.agentId}`);
  return card;
}

/** 从现在起，这些终端第 `nth` 次读屏过 `delayOf` 毫秒才答（null = 永远不答）；返回一共读了几次。 */
export function answerReadsAfter(
  board: ObservedBoard,
  ais: readonly HandStartedClaude[],
  delayOf: (read: { readonly ai: HandStartedClaude; readonly nth: number }) => number | null,
): () => number {
  const reads = new Map<string, number>();
  let total = 0;
  board.herdr.setHandler("terminal.read", (raw) => {
    const { terminal } = z.object({ terminal: z.string() }).parse(raw);
    const ai = ais.find(({ spec }) => spec.address === terminal || spec.name === terminal || terminal.endsWith(`/${spec.address}`));
    if (ai === undefined) throw new Error(`no such terminal: ${terminal}`);
    total += 1;
    const nth = (reads.get(ai.agentId) ?? 0) + 1;
    reads.set(ai.agentId, nth);
    const reply = { text: board.core.screenText(ai.spec.address), complete: true, how: "screen", why: null };
    const delay = delayOf({ ai, nth });
    return delay === 0 ? reply : new Promise((resolve) => {
      if (delay !== null) setTimeout(() => { resolve(reply); }, delay);
    });
  });
  return () => total;
}

/** 从现在起读这个终端：头一次过 `delayMs` 毫秒才答，答的还是没画完的半截批准框；它答了以后，再读都立刻拿到整张。 */
export function answerHalfPaintedAfter(board: ObservedBoard, ai: HandStartedClaude, delayMs: number): void {
  const whole = board.core.screenText(ai.spec.address);
  const half = whole.slice(0, whole.indexOf("╌\n") + 2);
  let painted = false;
  board.herdr.setHandler("terminal.read", () => {
    if (painted) return { text: whole, complete: true, how: "screen", why: null };
    return new Promise((resolve) => {
      setTimeout(() => {
        painted = true;
        resolve({ text: half, complete: true, how: "screen", why: null });
      }, delayMs);
    });
  });
}

/** 从现在起读这个终端：头一次立刻答，是没画完的半截批准框；第二次过 `delayMs` 毫秒才答整张；它答之前别的读都还是半截，之后都是整张。 */
export function answerWholeSlowlyAfterHalf(board: ObservedBoard, ai: HandStartedClaude, delayMs: number): void {
  const whole = board.core.screenText(ai.spec.address);
  const half = whole.slice(0, whole.indexOf("╌\n") + 2);
  let reads = 0;
  let painted = false;
  board.herdr.setHandler("terminal.read", () => {
    reads += 1;
    if (reads !== 2) return { text: painted ? whole : half, complete: true, how: "screen", why: null };
    return new Promise((resolve) => {
      setTimeout(() => {
        painted = true;
        resolve({ text: whole, complete: true, how: "screen", why: null });
      }, delayMs);
    });
  });
}
