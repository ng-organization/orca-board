// 假终端读屏答得慢：慢多久就是这里要模仿的行为，不是测试在干等。
import { z } from "zod";
import type { ObservedBoard } from "../board-observed-question-keys-test-fixture.ts";
import type { HandStartedClaude } from "../testing/stale-question-card-test-fixture.ts";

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
