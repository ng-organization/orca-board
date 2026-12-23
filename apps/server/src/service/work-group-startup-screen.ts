import type { AiProgramEntry } from "@orca-board/contract";
import type { HerdrStatus } from "../adapters/herdr-types.ts";
import { findBottomMenus } from "./watchdog-bottom-menu.ts";
import { matchTerminalPrompt, type WatchdogPromptMatch } from "./watchdog-prompt-rules.ts";

/** Where the options of a trust dialog are and which directories it shows; unknown parts are null. */
export interface TrustDialogChoice {
  readonly consentOptionIndex: number | null;
  readonly cursorOptionIndex: number | null;
  readonly shownDirectory: string | null;
  /** Only shown in a git worktree, where the dialog is about the main repository. */
  readonly openedFromDirectory: string | null;
}

type StartupDialog =
  /** `choice` is null when the wording is not one that may be confirmed automatically. */
  | { readonly kind: "trust"; readonly choice: TrustDialogChoice | null }
  /** `trust_contradicted`: the screen shows a trust dialog, but the program reports something else. */
  | { readonly kind: "trust_contradicted" | "add_directory" | "login" | "unrecognized" };

const ADD_DIRECTORY_TITLE = /^adding a new directory:$/iu;
const LOGIN_TITLE = /^select login method:?$/iu;
/**
 * The prompt rules name programs by their command, the role tables by adapter. Only Claude's trust dialog is confirmed
 * so far: the rules for agy do not match what the real program shows yet (#1629).
 */
const RULE_PROGRAMS: Readonly<Partial<Record<AiProgramEntry["adapter"], string>>> = { "builtin:claude_code": "claude", "builtin:agy": "agy" };

function confirmableChoice(match: WatchdogPromptMatch | null): TrustDialogChoice | null {
  return match?.kind === "trust_prompt" && match.exactLayout && match.trustChoice?.questionRecognized === true ? match.trustChoice : null;
}

/** Names the dialog a freshly started program shows, by the same rules the watchdog uses; null when it shows none. */
export function readStartupDialog(params: {
  readonly adapter: AiProgramEntry["adapter"];
  readonly status: HerdrStatus | null;
  /** Top to bottom, untrimmed. */
  readonly screenLines: readonly string[];
}): StartupDialog | null {
  const { adapter, status, screenLines } = params;
  const aiProgram = RULE_PROGRAMS[adapter] ?? adapter;
  const match = matchTerminalPrompt({ aiProgram, status, screenLines });
  const choice = confirmableChoice(match);
  if (choice !== null) return { kind: "trust", choice };
  // Only to name what is there: a dialog the rules do not offer for confirmation is never confirmed.
  const onScreen = matchTerminalPrompt({ aiProgram, status: null, screenLines });
  if (confirmableChoice(onScreen) !== null) return { kind: "trust_contradicted" };
  if (match?.kind === "trust_prompt" || (onScreen?.kind === "trust_prompt" && onScreen.exactLayout)) return { kind: "trust", choice: null };
  const menu = findBottomMenus(screenLines).find((found) => found.exactLayout && found.hints.length > 0);
  const title = menu?.header[0] ?? "";
  if (ADD_DIRECTORY_TITLE.test(title)) return { kind: "add_directory" };
  if (LOGIN_TITLE.test(title)) return { kind: "login" };
  return menu !== undefined ? { kind: "unrecognized" } : null;
}
