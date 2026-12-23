// #1168 复审：放宽认框以后，正文引用的框不能触发自动处置；提问框不算确认框；旧版信任框标题的放行条件。
import { expect, it } from "vitest";
import type { HerdrStatus } from "../adapters/herdr-types.ts";
import { AGY_QUOTA_BOX, CLAUDE_TRUST } from "../testing/watchdog-screens-1168-test-fixture.ts";
import { matchTerminalPrompt } from "./watchdog-prompt-rules.ts";

const match = (aiProgram: string, screen: string, status: HerdrStatus | null = null) =>
  matchTerminalPrompt({ aiProgram, status, screenLines: screen.split("\n") });

const QUICK_CHECK = "Quick safety check: Is this a project you created or one you trust?";
const oldTrustBox = (consent = "Yes, I trust this folder", details: readonly string[] = [QUICK_CHECK]): string => [
  "Accessing workspace:", "", "/work/repo", "", ...details, "",
  `❯ 1. ${consent}`, "  2. No, exit", "", "Enter to confirm · Esc to cancel",
].join("\n");

it("#1168 框原样停在屏幕底部才算认得准，可以自动处置", () => {
  expect(match("agy", AGY_QUOTA_BOX)).toMatchObject({ kind: "quota_prompt", exactLayout: true });
  expect(match("claude", CLAUDE_TRUST)).toMatchObject({ kind: "trust_prompt", exactLayout: true });
});

it.each([
  ["agy", AGY_QUOTA_BOX, "Running tests 3/12"],
  ["agy", AGY_QUOTA_BOX, "That is the box the matcher has to find."],
  ["agy", AGY_QUOTA_BOX, "Tables done, continue"],
  ["claude", CLAUDE_TRUST, "This is what a new folder shows."],
  ["claude", CLAUDE_TRUST, "Tables done, continue"],
  ["claude", oldTrustBox(), "This is the older wording."],
])("#1168 %s 引用整个框、后面跟一行正文：最多算认得不准，不能自动处置", (program, box, after) => {
  expect(match(program, `${box}\n${after}`)).toMatchObject({ exactLayout: false });
});

it("#1168 靠拼接折行提示才认出的信任框，也算认得不准", () => {
  const wrapped = CLAUDE_TRUST.replace("Enter to confirm · Esc to exit", "Tab to add more notes · Enter to\n   confirm · Esc to exit");
  expect(match("claude", wrapped)).toMatchObject({ kind: "trust_prompt", exactLayout: false });
});

it.each([
  ["agy", `${AGY_QUOTA_BOX}\n⠋ Running tests`],
  ["claude", `${CLAUDE_TRUST}\n⠹ Reading files`],
  ["claude", `${CLAUDE_TRUST}\nTables updated\n❯ continue`],
  ["claude", `${CLAUDE_TRUST}\nTab to add notes\n❯ continue`],
  ["claude", `${CLAUDE_TRUST}\nEsc to stop\n⠋ then continue`],
])("#1168 %s 引用的框下面已经是转圈或输入框：根本不算停在框上", (program, screen) => {
  expect(match(program, screen)).toBeNull();
});

const YES_NO = ["Do you want to deploy now?", "", "❯ 1. Yes", "  2. No"];

it("#1168 终端自己报在问问题：不按确认框、计划框判", () => {
  const asking: HerdrStatus = { state: "blocked", app: "claude-code", kind: "question" };
  const plan = ["Would you like to proceed?", "", "❯ 1. Yes, and auto-accept edits", "  2. Tell Claude what to change"];
  expect(match("claude", YES_NO.join("\n"), asking)).toBeNull();
  expect(match("claude", plan.join("\n"), asking)).toBeNull();
  expect(match("claude", YES_NO.join("\n"))?.kind, "没报在问问题的照旧算确认框").toBe("approval_prompt");
});

it("#1168 带 Chat about this 的提问框不算确认框，单独隔在横线下面也认得", () => {
  const hint = ["", "Enter to select · ↑/↓ to navigate · Esc to cancel"];
  const flat = [...YES_NO, "  3. Chat about this", ...hint].join("\n");
  const ruled = [...YES_NO, "  3. Type something.", "─".repeat(40), "  4. Chat about this", ...hint].join("\n");
  const blocked: HerdrStatus = { state: "blocked", app: "claude-code" };
  for (const screen of [flat, ruled]) {
    expect(match("claude", screen), screen).toBeNull();
    expect(match("claude", screen, blocked), screen).toBeNull();
  }
  const mentioned = ["  Chat about this", ...YES_NO, ...hint].join("\n");
  expect(match("claude", mentioned)?.kind, "只是框里的内容提到，仍是确认框").toBe("approval_prompt");
});

it("#1168 旧版标题 Accessing workspace: 条件齐了才认这个问法，缺一样都不认", () => {
  const recognized = (screen: string) => match("claude", screen)?.trustChoice?.questionRecognized;
  expect(match("claude", oldTrustBox())).toMatchObject({ exactLayout: true, trustChoice: { consentOptionIndex: 0, cursorOptionIndex: 0, questionRecognized: true } });
  expect(recognized(oldTrustBox("Yes, I trust this folder", [])), "没有 Quick safety check 那句").toBe(false);
  expect(recognized(`$ claude\n${oldTrustBox()}`), "标题不在第一行").toBe(false);
  expect(recognized(oldTrustBox("Yes, I trust this repository")), "选项不是这一句").toBe(false);
  expect(recognized(oldTrustBox("Yes, proceed")) ?? false, "这个标题不放行 Yes, proceed").toBe(false);
});
