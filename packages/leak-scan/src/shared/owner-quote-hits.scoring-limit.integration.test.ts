/**
 * 重复太多按拦下：一趟里的命中总数超过上限就不再往下查。内容都是现造的。
 */
import { describe, expect, it } from "vitest";
import { MAX_OWNER_QUOTE_HITS, OwnerQuoteTooRepetitiveError, createOwnerQuoteMatcher, tokenizeMixedUnits } from "../index.ts";
import { collectShingleHits, type ShinglePosting } from "./owner-quote-hits.ts";

/** 四个查询位置一共给出 `total` 个命中。 */
function collect(total: number): number {
  const quarter = Math.floor(total / 4);
  const sizes = [quarter, quarter, quarter, total - 3 * quarter];
  let asked = 0;
  const hits = collectShingleHits(tokenizeMixedUnits("甲乙丙丁戊己庚辛壬"), 6, () => {
    const size = sizes[asked] ?? 0;
    asked += 1;
    return Array.from(Array.from({ length: size }).keys(), (at): ShinglePosting => ({ docIdx: at % 2, pos: at }));
  });
  return [...hits.values()].reduce((sum, list) => sum + list.length, 0);
}

function inspectRepeated(messages: readonly string[], sent: string): () => unknown {
  const matcher = createOwnerQuoteMatcher();
  for (const message of messages) matcher.addOwnerMessage(message);
  return () => matcher.inspect(sent);
}

describe("重复太多按拦下", () => {
  it("正好到上限照常查，多一个就拦", () => {
    expect(collect(MAX_OWNER_QUOTE_HITS)).toBe(MAX_OWNER_QUOTE_HITS);
    expect(() => collect(MAX_OWNER_QUOTE_HITS + 1)).toThrow(OwnerQuoteTooRepetitiveError);
  });

  it("按一趟的总数算：每条原话单独不到上限，加起来超了也拦", () => {
    const message = "甲".repeat(1500);

    expect(inspectRepeated([message, message], message)).toThrow(OwnerQuoteTooRepetitiveError);
  });

  it("错误里不带原文", () => {
    const run = inspectRepeated(["甲".repeat(2100)], "甲".repeat(2100));

    expect(run).toThrow(/^too_repetitive$/u);
  });
});
