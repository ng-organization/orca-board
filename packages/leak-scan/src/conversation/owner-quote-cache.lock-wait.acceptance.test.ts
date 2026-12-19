// #804 验收预写（标准 2）：不靠单纯拉长默认等锁上限过关。
// 并发长更新期间不误拦的复现与判定在 tools/guard/outbound-github/outbound-github.owner-quote-cache-contention.acceptance.e2e.test.ts
// 和 tools/guard/outbound-github/outbound-github.owner-quote-lock.acceptance.e2e.test.ts（要起子进程，放在 e2e）。
import { expect, it } from "vitest";
import { DEFAULT_CACHE_BUSY_TIMEOUT_MS } from "../shared/sqlite-cache-error.ts";

it("标准 2：原话库默认等锁上限 DEFAULT_CACHE_BUSY_TIMEOUT_MS 不放宽，仍不超过 60 秒", () => {
  expect(DEFAULT_CACHE_BUSY_TIMEOUT_MS).toBeLessThanOrEqual(60_000);
});
