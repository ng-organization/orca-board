/**
 * #1686 验收预写：算分改严。样本全是现造的。
 */
import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { createOwnerQuoteMatcher } from "../index.ts";

const TIME_LIMIT_MS = 15_000;
const MEMORY_LIMIT_MB = 768;

/** 整个文件里峰值内存涨了多少。maxRSS 的单位是 KB。 */
const peakAtStart = process.resourceUsage().maxRSS;
const peakGrowthMb = (): number => (process.resourceUsage().maxRSS - peakAtStart) / 1024;

describe("算分改严", () => {
  it("样本六", () => {
    const said = "甲".repeat(1_500);
    const matcher = createOwnerQuoteMatcher();
    matcher.addOwnerMessage(said);
    const started = performance.now();
    const verdict = matcher.inspect(said);
    const ms = performance.now() - started;
    expect(verdict.matched).toBe(true);
    expect(ms).toBeLessThan(TIME_LIMIT_MS);
    expect(peakGrowthMb()).toBeLessThan(MEMORY_LIMIT_MB);
  });
});
