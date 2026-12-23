// 哪些话算 AI 程序自带的状态。只认见过真实样本的句式，按程序分；没见过的一律不算，照样显示。
//
// 给实现的人：新模块 agent-activity-text.ts 只需要对外给这一个判断，
//   isBuiltInStatusText(provider: AgentProvider, text: string): boolean
// 标题过没过时怎么记、放在哪，测试不管，只从看板上看结果（见 agent-activity-text.board.test.ts）。
import { expect, it } from "vitest";
import { isBuiltInStatusText } from "./agent-activity-text.ts";

it.each([
  "1 shell still running",
  "2 shells still running",
  "14 shells still running",
  "1 monitor still running",
  "3 monitors still running",
  "1 agent still running",
])("Claude Code 自带的状态：%s", (text) => {
  expect(isBuiltInStatusText("claude_code", text)).toBe(true);
});

it.each([
  "Reading the failed CI job's log",
  "Checking why 2 shells are still running",
  "Checking why 2 shells still running",
  "2 shells still running after the restart, checking why",
  "Splitting the two complex functions and rechecking",
  "still running",
  "Tests still running",
  "Running cd /work/alpha && pnpm test…",
  "正在看 1 shell still running 是哪来的",
])("Claude Code 真在说干什么，不算自带状态：%s", (text) => {
  expect(isBuiltInStatusText("claude_code", text)).toBe(false);
});

it("按程序分：别家没见过这种写法，不拿 Claude Code 的句式去套", () => {
  expect(isBuiltInStatusText("agy", "1 shell still running")).toBe(false);
  expect(isBuiltInStatusText("codex", "1 shell still running")).toBe(false);
});
