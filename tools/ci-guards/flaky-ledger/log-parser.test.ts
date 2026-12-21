import { describe, expect, it } from "vitest";
import {
  cleanJobLogLine,
  dedupeFailureEntries,
  extractFailuresFromJobLog,
  isSummaryCheckJob,
  normalizeJobGroupName,
  stripAnsi,
} from "./log-parser.ts";

const ESC = "\u001b";

describe("log-parser", () => {
  it("剥离 ANSI CSI、OSC 与单字符转义序列", () => {
    const input = `${ESC}[41m${ESC}[1m FAIL ${ESC}[22m${ESC}[49m ${ESC}]0;window title\u0007hello${ESC}c`;
    expect(stripAnsi(input)).toBe(" FAIL  hello");
  });

  it("清洗 GitHub Actions 日志行的时间戳前缀、BOM 与回车", () => {
    const raw = `\ufeff2026-11-02T11:30:00.1234567Z ${ESC}[31mError: boom${ESC}[39m\r`;
    expect(cleanJobLogLine(raw)).toBe("Error: boom");
  });

  it("识别汇总 job check 并归一化分片 job 名", () => {
    expect(isSummaryCheckJob("check")).toBe(true);
    expect(isSummaryCheckJob(" CHECK ")).toBe(true);
    expect(isSummaryCheckJob("test-unit")).toBe(false);
    expect(normalizeJobGroupName("test-e2e (3)")).toBe("test-e2e");
    expect(normalizeJobGroupName("test-unit")).toBe("test-unit");
  });

  it("提取三种 Vitest FAIL 格式的测试文件路径并去重", () => {
    const log = [
      `2026-11-02T11:30:00.0000000Z ${ESC}[41m FAIL ${ESC}[49m [unit] packages/contract/src/a.test.ts > suite > case 1`,
      `2026-11-02T11:30:00.0070000Z ${ESC}[41m FAIL ${ESC}[49m [unit] packages/contract/src/a.test.ts > suite > case 2`,
      `2026-11-02T11:30:00.0140000Z ${ESC}[41m FAIL ${ESC}[49m ${ESC}[30m${ESC}[45m integration ${ESC}[49m${ESC}[39m apps/server/src/b.integration.test.ts > s > c`,
      `2026-11-02T11:30:00.0210000Z ${ESC}[41m FAIL ${ESC}[49m ./tools/testing/c.e2e.test.ts > scenario`,
      `2026-11-02T11:30:00.0280000Z  ${ESC}[32m✓${ESC}[39m packages/contract/src/passing.test.ts (3 tests)`,
    ].join("\n");

    expect(extractFailuresFromJobLog("test-unit", log)).toEqual([
      { kind: "test-file", key: "packages/contract/src/a.test.ts", displayName: "a.test.ts" },
      { kind: "test-file", key: "apps/server/src/b.integration.test.ts", displayName: "b.integration.test.ts" },
      { kind: "test-file", key: "tools/testing/c.e2e.test.ts", displayName: "c.e2e.test.ts" },
    ]);
  });

  it("汇总 job check 始终返回空列表", () => {
    const log = "2026-11-02T11:30:00.0000000Z FAIL [unit] tools/noise.test.ts > should ignore";
    expect(extractFailuresFromJobLog("check", log)).toEqual([]);
  });

  it("没有标准 FAIL 行时提取归一化故障键，忽略通用退出行", () => {
    const log = [
      `2026-11-02T11:30:00.0000000Z ${ESC}[31mError: apiResponse.json: Response has been disposed${ESC}[39m`,
      "2026-11-02T11:30:00.0070000Z   ❯ network.js:412:11",
      "2026-11-02T11:30:00.0140000Z ##[error]Process completed with exit code 1.",
    ].join("\n");

    expect(extractFailuresFromJobLog("test-e2e (3)", log)).toEqual([
      {
        kind: "fault",
        key: "test-e2e: apiResponse.json: Response has been disposed",
        displayName: "test-e2e: apiResponse.json: Response has been disposed",
      },
    ]);
  });

  it("跨 job 去重时保持首次出现顺序", () => {
    const first = { kind: "test-file", key: "a.test.ts", displayName: "a.test.ts" } as const;
    const second = { kind: "fault", key: "test-e2e: timeout", displayName: "test-e2e: timeout" } as const;
    expect(dedupeFailureEntries([first, second, first])).toEqual([first, second]);
  });
});
