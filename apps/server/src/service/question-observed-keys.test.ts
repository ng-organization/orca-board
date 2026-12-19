import { expect, it } from "vitest";
import { parseActivePromptFromScreen } from "./question-observed-screen-parse.ts";
import {
  isSameApprovalStillOnScreen,
  isSameAskItemStillOnScreen,
  planApprovalKeysForScreen,
  planAskUserKeysForScreen,
} from "./question-observed-screen.ts";

const RULE = "─".repeat(60);

it("parses active prompt with ANSI reverse-video cursor and ignores historical numbered lists above rule", () => {
  const screen = [
    "● Previous steps:",
    "  1. Checked cache",
    "  2. Prepared patch",
    RULE,
    " ☐ Target branch",
    "",
    "Which branch should we merge into?",
    "",
    "  1. main",
    "\u001b[7m  2. release-2026-12\u001b[0m",
    "  3. draft-pr",
    "  4. Type something.",
    RULE,
    "Enter to select · ↑/↓ to navigate · Esc to cancel",
  ].join("\n");

  const parsed = parseActivePromptFromScreen(screen);
  expect(parsed?.options.map((o) => ({ label: o.cleanLabel, cursor: o.hasCursor }))).toEqual([
    { label: "main", cursor: false },
    { label: "release-2026-12", cursor: true },
    { label: "draft-pr", cursor: false },
    { label: "Type something.", cursor: false },
  ]);

  const item = {
    question: "Which branch should we merge into?",
    multiSelect: false,
    allowFreeText: false,
    options: [{ label: "main" }, { label: "release-2026-12" }, { label: "draft-pr" }],
  };
  expect(planAskUserKeysForScreen(screen, item, { question: item.question, selectedLabels: ["draft-pr"] })).toEqual({
    ok: true,
    keys: ["down", "enter"],
  });
  expect(isSameAskItemStillOnScreen(screen, item)).toBe(true);
});

it("rejects command spoofing where screen appends extra shell commands after expected command", () => {
  const detail = {
    toolName: "Bash",
    summary: "Build workspace",
    command: "pnpm run build",
    inputPreview: null,
    suggestions: [],
  };
  const spoofedScreen = [
    "● I will run pnpm run build next.",
    RULE,
    " Bash command",
    "",
    "   pnpm run build && rm -rf ./dist-cache",
    "",
    " Do you want to proceed?",
    " ❯ 1. Yes",
    "   2. No, and tell Claude what to do differently (esc)",
    "",
    " Esc to cancel",
  ].join("\n");

  expect(planApprovalKeysForScreen(spoofedScreen, detail, { kind: "approval", decision: "allow" })).toEqual({
    ok: false,
    reason: "command_mismatch",
  });
  expect(isSameApprovalStillOnScreen(spoofedScreen, detail)).toBe(false);
});

it("plans space-toggles and submit navigation for multi-select checkbox prompts", () => {
  const screen = [
    RULE,
    "Which checks should run?",
    "❯ 1. [x] lint",
    "  2. [ ] typecheck",
    "  3. [ ] e2e",
    "  4. Submit",
    RULE,
    "Space to toggle · Enter to select",
  ].join("\n");
  const item = {
    question: "Which checks should run?",
    multiSelect: true,
    allowFreeText: false,
    options: [{ label: "lint" }, { label: "typecheck" }, { label: "e2e" }],
  };
  const plan = planAskUserKeysForScreen(screen, item, {
    question: item.question,
    selectedLabels: ["typecheck", "e2e"],
  });
  expect(plan).toEqual({
    ok: true,
    keys: ["space", "down", "space", "down", "space", "down", "enter"],
  });
});
