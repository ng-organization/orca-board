import { expect, it } from "vitest";
import { formatFullHistoryTimingLog } from "./scan-git-cli.ts";
import {
  DEFAULT_FULL_HISTORY_GITLEAKS_TIMEOUT_MS,
  DEFAULT_GIT_GITLEAKS_TIMEOUT_MS,
} from "./types.ts";

it("全历史扫描时限独立为 15 分钟，默认推送/提交时限保持 60 秒", () => {
  expect(DEFAULT_FULL_HISTORY_GITLEAKS_TIMEOUT_MS).toBe(15 * 60_000);
  expect(DEFAULT_GIT_GITLEAKS_TIMEOUT_MS).toBe(60_000);
});

it("formatFullHistoryTimingLog 输出各段用时、提交数、字节数、处理器型号和核数，并折叠多余空白", () => {
  const withPrivate = formatFullHistoryTimingLog({
    extractMs: 12.34,
    defaultRuleMs: 45.67,
    privateRuleMs: 38.91,
    commitCount: 12,
    totalBytes: 4096,
    cpuModel: "  Example  CPU   Model  ",
    cpuCores: 8,
  });
  expect(withPrivate).toBe(
    "[全历史扫描] 取内容 12.3ms，默认规则 45.7ms，私人词规则 38.9ms；提交 12 个，字节 4096；处理器 Example CPU Model，核数 8\n",
  );

  const withoutPrivate = formatFullHistoryTimingLog({
    extractMs: Number.NaN,
    defaultRuleMs: -5,
    commitCount: 0,
    totalBytes: 0,
    cpuModel: "   ",
    cpuCores: 2,
  });
  expect(withoutPrivate).toBe(
    "[全历史扫描] 取内容 0.0ms，默认规则 0.0ms；提交 0 个，字节 0；处理器 未知，核数 2\n",
  );
});
