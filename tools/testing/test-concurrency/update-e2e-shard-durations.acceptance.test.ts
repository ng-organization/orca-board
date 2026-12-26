import { describe, expect, it } from "vitest";
import { buildE2eShardDurationsFromLogs } from "./update-e2e-shard-durations.ts";

function makeVitestLog(bodyLines: readonly string[], totalCount: number): string {
  return [
    "2026-12-26T01:02:03.456Z  \u001b[1mRUN\u001b[22m  v5.1.1 /repo",
    "",
    ...bodyLines,
    "",
    `2026-12-26T01:02:09.000Z  Test Files  ${String(totalCount)} passed (${String(totalCount)})`,
    "",
  ].join("\n");
}

function makeStandardRunLog(bodyLines: readonly string[], totalCount: number): string {
  return [
    "2026-12-26T01:02:03.456Z  RUN  v5.1.1 /repo",
    "",
    ...bodyLines,
    "",
    `2026-12-26T01:02:09.000Z  Test Files  ${String(totalCount)} passed (${String(totalCount)})`,
    "",
  ].join("\n");
}

describe("buildE2eShardDurationsFromLogs", () => {
  it("只收集 e2e 且有有限毫秒数的文件，兼容时间戳、ANSI、非 e2e 行、跳过文件与堆占用后缀", () => {
    const shard1 = makeStandardRunLog(
      [
        "2026-12-26T01:02:04.000Z  \u001b[32m✓\u001b[39m  e2e  apps/server/src/a.e2e.test.ts (3 tests) 12500ms",
        "2026-12-26T01:02:04.100Z  ✓  unit  apps/server/src/u.test.ts (1 test) 90ms",
        "2026-12-26T01:02:04.200Z  ↓  e2e  apps/server/src/skipped.e2e.test.ts (2 tests)",
      ],
      3,
    );
    const shard2 = makeVitestLog(
      [
        "2026-12-26T01:02:05.000Z  ×  e2e  tools/guard/x.e2e.test.ts (2 tests) 4321ms 120 MB heap used",
        "2026-12-26T01:02:05.100Z  ✓  integration  tools/quality/y.integration.test.ts (1 test) 800ms",
        "2026-12-26T01:02:05.200Z  ✓  e2e  packages/leak-scan/z.e2e.test.ts (1 test) 0ms",
      ],
      3,
    );

    const result = buildE2eShardDurationsFromLogs(51957050022, [shard1, shard2]);

    expect(result).toEqual({
      runId: 51957050022,
      durationsMs: {
        "apps/server/src/a.e2e.test.ts": 12500,
        "tools/guard/x.e2e.test.ts": 4321,
        "packages/leak-scan/z.e2e.test.ts": 0,
      },
    });
  });

  it("任一日志缺少开跑行、缺少汇总行或文件数不符时抛错", () => {
    const valid = makeStandardRunLog(
      [" ✓  e2e  apps/server/src/ok.e2e.test.ts (1 test) 100ms"],
      1,
    );
    const noRun = "some random ci output without vitest header\n";
    const truncated = " RUN  v5.1.1 /repo\n\n ✓  e2e  apps/server/src/a.e2e.test.ts (1 test) 100ms\n";
    const wrongCount = makeStandardRunLog(
      [" ✓  e2e  apps/server/src/a.e2e.test.ts (1 test) 100ms"],
      2,
    );

    expect(() => buildE2eShardDurationsFromLogs(123, [noRun])).toThrow();
    expect(() => buildE2eShardDurationsFromLogs(123, [valid, truncated])).toThrow();
    expect(() => buildE2eShardDurationsFromLogs(123, [wrongCount])).toThrow();
  });

  it("没有可记录的 e2e 文件时抛错（空日志数组、只有非 e2e、e2e 全跳过）", () => {
    const onlyUnit = makeStandardRunLog(
      [" ✓  unit  apps/server/src/u.test.ts (1 test) 50ms"],
      1,
    );
    const onlySkippedE2e = makeStandardRunLog(
      [" ↓  e2e  apps/server/src/s.e2e.test.ts (1 test)"],
      1,
    );

    expect(() => buildE2eShardDurationsFromLogs(123, [])).toThrow();
    expect(() => buildE2eShardDurationsFromLogs(123, [onlyUnit])).toThrow();
    expect(() => buildE2eShardDurationsFromLogs(123, [onlySkippedE2e])).toThrow();
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("runId 为 %s 时抛错", (runId) => {
    const valid = makeStandardRunLog(
      [" ✓  e2e  apps/server/src/ok.e2e.test.ts (1 test) 100ms"],
      1,
    );
    expect(() => buildE2eShardDurationsFromLogs(runId, [valid])).toThrow();
  });
});
