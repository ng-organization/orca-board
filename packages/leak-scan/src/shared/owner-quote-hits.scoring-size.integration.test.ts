/**
 * #1686 验收预写：算分改严。样本全是现造的。
 */
import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { createOwnerQuoteMatcher, type OwnerQuoteCheckResult } from "../index.ts";
import { expectedScore, freshText } from "../testing/owner-quote-scoring-test-fixture.ts";

const TIME_LIMIT_MS = 2_500;
const MEMORY_LIMIT_MB = 768;

/** 整个文件里峰值内存涨了多少。maxRSS 的单位是 KB。 */
const peakAtStart = process.resourceUsage().maxRSS;
const peakGrowthMb = (): number => (process.resourceUsage().maxRSS - peakAtStart) / 1024;

interface Measured {
  readonly verdict: OwnerQuoteCheckResult;
  readonly ms: number;
}

function inspect(said: string, sent: string): Measured {
  const matcher = createOwnerQuoteMatcher();
  matcher.addOwnerMessage(said);
  const started = performance.now();
  const verdict = matcher.inspect(sent);
  return { verdict, ms: performance.now() - started };
}

function expectWithinLimits(measured: Measured): void {
  expect(measured.ms).toBeLessThan(TIME_LIMIT_MS);
  expect(peakGrowthMb()).toBeLessThan(MEMORY_LIMIT_MB);
}

const han = freshText();
const T1 = han(6);
const T2 = han(10);
const T3 = han(14);
const T4 = han(30);
const COUNT = 300;

const BULK = Array.from({ length: COUNT }, () => `${T2}${T1}${han(8)}`);
const EXTRA = `${T4}${T1}${T3}${T4}`;
const SENT = `${T2}${T1}${T3}`;
const build = (index: number): string => [...BULK.slice(0, index), EXTRA, ...BULK.slice(index)].join("");

describe("算分改严", () => {
  it.each([
    ["样本一", 0],
    ["样本二", COUNT / 2],
    ["样本三", COUNT],
  ])("%s", (label, index) => {
    const said = build(index);
    const measured = inspect(said, SENT);
    expect(measured.verdict, label).toMatchObject({ matched: true, proseScoreUnits: 20 });
    expectWithinLimits(measured);
  });

  it("样本七", () => {
    const said = [...BULK.slice(0, 10), EXTRA, ...BULK.slice(10, 20)].join("");
    expect(inspect(said, SENT).verdict.proseScoreUnits).toBe(expectedScore([said], SENT));
  });

  it("样本四", () => {
    const said = T1.repeat(COUNT);
    const measured = inspect(said, said);
    expect(measured.verdict).toMatchObject({ matched: true, proseScoreUnits: 6 * COUNT });
    expectWithinLimits(measured);
  });

  it("样本五", () => {
    const said = Array.from({ length: COUNT }, () => `${T1}${han(9)}`).join("");
    const measured = inspect(said, `${T1}${han(30)}`);
    expect(measured.verdict).toMatchObject({ matched: false, proseScoreUnits: 6 });
    expectWithinLimits(measured);
  });

  it("样本六", () => {
    const said = "甲".repeat(1_500);
    const measured = inspect(said, said);
    expect(measured.verdict.matched).toBe(true);
    expectWithinLimits(measured);
  });
});
