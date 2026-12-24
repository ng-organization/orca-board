import type { CoreCall, FakeAiSpec, PromptOption, ScreenSpec, SelectScreen } from "./board-observed-question-keys-test-fixture.ts";

// #764 terminal screens as a hand-started Claude Code draws them (English chrome only; the question text, the
// options and the command come from the test), and a reading of the fake herdr-core call log.

const RULE = "─".repeat(72);

export interface AskPromptSpec {
  readonly intro: string;
  readonly header: string;
  readonly question: string;
  readonly options: readonly PromptOption[];
  readonly cursor?: number;
}

/** The AskUserQuestion picker: numbered options, the cursor mark on one, and Claude Code's own free-text row. */
export function claudeAskScreen(spec: AskPromptSpec): SelectScreen {
  return {
    kind: "select", indent: "", cursor: spec.cursor ?? 0, showCursor: true,
    above: [`● ${spec.intro}`, "", RULE, ` ☐ ${spec.header}`, "", spec.question, ""],
    options: [...spec.options, { label: "Type something.", freeText: true }],
    below: ["", RULE, "Enter to select · ↑/↓ to navigate · Esc to cancel"],
    after: `● User answered Claude's questions:\n  ⎿  · ${spec.question} → {label}\n\n✻ Committing… (esc to interrupt)`,
    afterCancel: "  ⎿  User declined to answer questions\n\n> \n  ? for shortcuts",
  };
}

/** What the screen shows once someone already answered the question in the terminal itself. */
export function claudeAnsweredScreen(question: string, label: string): ScreenSpec {
  return claudeWorkingScreen(`● User answered Claude's questions:\n  ⎿  · ${question} → ${label}`);
}

/** Claude Code back at work (no prompt open), below the given transcript lines. */
function claudeWorkingScreen(transcript: string): ScreenSpec {
  return { kind: "text", text: `${transcript}\n\n✻ Committing… (esc to interrupt · 12s)` };
}

/** Claude Code back at its plain input prompt (nothing to approve or choose). */
export function claudeIdlePromptScreen(transcript: string): ScreenSpec {
  return { kind: "text", text: `${transcript}\n\n${RULE}\n> \n${RULE}\n  ? for shortcuts` };
}

const PERMISSION_COLS = 120;
const PERMISSION_RULE = "─".repeat(PERMISSION_COLS);
const PERMISSION_DASH = "╌".repeat(PERMISSION_COLS);

export interface PermissionPromptSpec {
  readonly command: string;
  readonly description: string;
  /** false: the two-option form (Yes / No) Claude Code shows when it offers no automatic-allow option. */
  readonly offerAlways: boolean;
}

/** Claude Code's dashed Bash permission prompt with its "Yes" and "No" options. */
export function claudePermissionScreen(spec: PermissionPromptSpec): SelectScreen {
  const options = [
    "Yes",
    ...(spec.offerAlways ? ["Yes, and always allow access to demo-repo from this project"] : []),
    "No",
  ];
  return {
    kind: "select", indent: " ", cursor: 0, showCursor: true,
    above: [
      PERMISSION_RULE,
      " Bash command",
      ` ${spec.description}`,
      "",
      PERMISSION_DASH,
      ` ${spec.command}`,
      PERMISSION_DASH,
      "",
      " Do you want to proceed?",
    ],
    options: options.map((label) => ({ label })),
    below: ["", " tab to amend \u00b7 esc to cancel"],
    after: `● Bash(${spec.command})\n  ⎿  {label}\n\n✻ Running… (esc to interrupt)`,
    afterCancel: `● Bash(${spec.command})\n  ⎿  Interrupted by user\n\n> `,
  };
}

/** Keys that only move through or take a numbered option: arrows, enter, digits. Never text, never esc. */
const SAFE_OPTION_KEY = /^(?:up|down|enter|return|[1-9])$/iu;

export interface KeyPressReport {
  /** Screen reads of this AI's terminal after the mark and before its first key press (all reads if none). */
  readonly readsBeforeKeys: number;
  /** The `keys` of every `terminal.keys` call to this AI's terminal after the mark, in order. */
  readonly keyCalls: readonly (readonly string[])[];
  readonly unsafeKeys: readonly string[];
  /** Screen reads of this AI's terminal after its last key press. */
  readonly readsAfterKeys: number;
  /** `terminal.keys` calls after the mark to any other terminal. */
  readonly keysElsewhere: number;
  /** `terminal.send` (paste text) calls after the mark, to any terminal. */
  readonly textSends: number;
}

function aimsAt(call: CoreCall, ai: FakeAiSpec): boolean {
  const target = call.params["terminal"];
  return typeof target === "string" && (target === ai.address || target === ai.name || target.endsWith(`/${ai.address}`));
}

/** Reads the fake herdr-core call log from index `mark` on, for one AI's terminal. */
export function reportKeyPresses(calls: readonly CoreCall[], mark: number, ai: FakeAiSpec): KeyPressReport {
  const later = calls.slice(mark);
  const keyIndexes = later.flatMap((call, index) => (call.method === "terminal.keys" && aimsAt(call, ai) ? [index] : []));
  const firstKeys = keyIndexes[0] ?? later.length;
  const lastKeys = keyIndexes.at(-1) ?? later.length;
  const readsIn = (from: number, to: number): number =>
    later.slice(from, to).filter((call) => call.method === "terminal.read" && aimsAt(call, ai)).length;
  const keyCalls = keyIndexes.map((index) => {
    const keys = later[index]?.params["keys"];
    return Array.isArray(keys) ? keys.map((key) => String(key)) : [];
  });
  return {
    readsBeforeKeys: readsIn(0, firstKeys),
    keyCalls,
    unsafeKeys: keyCalls.flat().filter((key) => !SAFE_OPTION_KEY.test(key)),
    readsAfterKeys: keyIndexes.length === 0 ? 0 : readsIn(lastKeys + 1, later.length),
    keysElsewhere: later.filter((call) => call.method === "terminal.keys" && !aimsAt(call, ai)).length,
    textSends: later.filter((call) => call.method === "terminal.send").length,
  };
}
