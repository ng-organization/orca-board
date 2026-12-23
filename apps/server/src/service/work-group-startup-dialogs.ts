import { isDeepStrictEqual } from "node:util";
import type { AiProgramEntry, TrustConfirmed } from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrListResult, HerdrStatus } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { startupStopError, type StartupStop } from "./work-group-launch-failure.ts";
import { judgeTrustDirectory, type LaunchPlace } from "./work-group-trust-directory.ts";

const START_TIMEOUT_MS = 60_000;
const REACTION_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 500;
const MAX_CURSOR_MOVES = 3;

/** Where the options of a trust dialog are and which directories it shows; unknown parts are null. */
export interface TrustDialogChoice {
  readonly consentOptionIndex: number | null;
  readonly cursorOptionIndex: number | null;
  readonly shownDirectory: string | null;
  /** Only shown in a git worktree, where the dialog is about the main repository. */
  readonly openedFromDirectory: string | null;
}

export type StartupDialog =
  /** `choice` is null when the wording is not one that may be confirmed automatically. */
  | { readonly kind: "trust"; readonly choice: TrustDialogChoice | null }
  | { readonly kind: "add_directory" | "login" | "unrecognized" };

/** Names the dialog on a screen, or null when it shows none. */
type StartupDialogReader = (screen: {
  readonly adapter: AiProgramEntry["adapter"];
  readonly status: HerdrStatus | null;
  /** Top to bottom, untrimmed. */
  readonly screenLines: readonly string[];
}) => StartupDialog | null;

export interface StartupDialogParams {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly logger: ServerLogger;
  readonly address: string;
  readonly program: Pick<AiProgramEntry, "adapter">;
  readonly place: LaunchPlace;
  /** Without it every dialog counts as unrecognised, and one the program does not report is not noticed. */
  readonly readStartupDialog?: StartupDialogReader | undefined;
}

type Look =
  | { readonly kind: "past"; readonly state: string }
  /** `stop` is what it counts as when the time runs out; `screenRead` is false when this look did not get to see the screen. */
  | { readonly kind: "waiting"; readonly state: string; readonly stop: StartupStop; readonly screenRead: boolean }
  | { readonly kind: "stopped"; readonly state: string; readonly stop: StartupStop }
  | { readonly kind: "trust"; readonly state: string; readonly choice: TrustDialogChoice | null };

interface Progress {
  confirmedAtMs: number | null;
  confirmed: TrustConfirmed | null;
  cursorMoves: number;
  /** What the previous look would have stopped for: a half-drawn screen must not end a launch. */
  suspected: StartupStop | null;
  missedLast: boolean;
  /** Whether the last screen that could be read showed a trust dialog. */
  atTrustDialog: boolean;
}

function classifyScreen(params: StartupDialogParams, status: HerdrStatus | null, screenLines: readonly string[]): Look {
  const state = status?.state ?? "unreported";
  const dialog = params.readStartupDialog?.({ adapter: params.program.adapter, status, screenLines }) ?? null;
  if (dialog?.kind === "trust") return { kind: "trust", state, choice: dialog.choice };
  if (dialog !== null && dialog.kind !== "unrecognized") return { kind: "stopped", state, stop: dialog.kind };
  if (status?.kind === "login" || status?.kind === "permission") return { kind: "stopped", state, stop: status.kind };
  return dialog !== null || status !== null ? { kind: "stopped", state, stop: "unrecognized" } : { kind: "waiting", state, stop: "no_response", screenRead: true };
}

/** What is on the screen now, without history; null when it could not be read, or not all of it. */
async function readScreenLines(params: StartupDialogParams): Promise<readonly string[] | null> {
  try {
    const screen = await params.herdrClient.readTerminalScreen?.({ terminal: params.address });
    return screen?.complete === true ? screen.text.split("\n") : null;
  } catch (err: unknown) {
    return err instanceof Error ? null : null;
  }
}

async function listOrNull(params: Pick<StartupDialogParams, "herdrClient">): Promise<HerdrListResult | null> {
  try {
    return await params.herdrClient.listTerminals(true);
  } catch (err: unknown) {
    return err instanceof Error ? null : null;
  }
}

/** The state to name in a report: what the program says of itself, "unreported", "exited", "gone" from the list or "unknown". */
export async function readLaunchedState(params: Pick<StartupDialogParams, "herdrClient" | "address">): Promise<string> {
  const listed = await listOrNull(params);
  const terminal = listed?.terminals.find((item) => item.address === params.address);
  if (listed === null) return "unknown";
  if (terminal === undefined) return "gone";
  if (terminal.state === "finished") return "exited";
  return (terminal.reported ? terminal.status?.state : undefined) ?? "unreported";
}

async function observe(params: StartupDialogParams, progress: Progress): Promise<Look> {
  const listed = await listOrNull(params);
  if (listed === null) return { kind: "waiting", state: "unknown", stop: "no_response", screenRead: false };
  const terminal = listed.terminals.find((item) => item.address === params.address);
  // A remote list may lag behind a fresh terminal once; missing twice means it is gone, which the delivery reports.
  const missedTwice = terminal === undefined && progress.missedLast;
  progress.missedLast = terminal === undefined;
  if (terminal === undefined) return missedTwice ? { kind: "past", state: "gone" } : { kind: "waiting", state: "unknown", stop: "no_response", screenRead: false };
  if (terminal.state === "finished") return { kind: "past", state: "exited" };
  const status = terminal.reported ? (terminal.status ?? null) : null;
  if (status !== null && status.state !== "blocked") return { kind: "past", state: status.state };
  const screenLines = await readScreenLines(params);
  if (screenLines === null) return { kind: "waiting", state: status?.state ?? "unreported", stop: status !== null ? "screen_unreadable" : "no_response", screenRead: false };
  return classifyScreen(params, status, screenLines);
}

async function lookOnce(params: StartupDialogParams, progress: Progress): Promise<Look> {
  const look = await observe(params, progress);
  if (look.kind !== "waiting" || look.screenRead) progress.atTrustDialog = look.kind === "trust";
  return look;
}

async function pressKeys(params: StartupDialogParams, keys: readonly string[]): Promise<boolean> {
  try {
    if (params.herdrDispatch.sendTerminalKeys === undefined) return false;
    await params.herdrDispatch.sendTerminalKeys({ terminal: params.address, keys });
    return true;
  } catch (err: unknown) {
    return err instanceof Error ? false : false;
  }
}

/** Moves the cursor first and confirms only once the screen shows it on the consenting option, since the default one exits. */
async function answerTrust(params: StartupDialogParams, { choice, state }: Extract<Look, { kind: "trust" }>, progress: Progress): Promise<StartupStop | null> {
  if (progress.confirmedAtMs !== null) return Date.now() - progress.confirmedAtMs >= REACTION_TIMEOUT_MS ? "trust_no_reaction" : null;
  if (choice === null || choice.consentOptionIndex === null || choice.cursorOptionIndex === null) {
    return "trust_unknown_wording";
  }
  const refusal = await judgeTrustDirectory(params.herdrClient, params.place, choice);
  if (refusal !== null) return refusal;
  // Checking the directories took a while: press only when the very same dialog, cursor included, is still there.
  const now = await lookOnce(params, progress);
  if (now.kind !== "trust" || !isDeepStrictEqual(now.choice, choice)) return null;
  const steps = choice.consentOptionIndex - choice.cursorOptionIndex;
  if (steps !== 0) {
    progress.cursorMoves += 1;
    if (progress.cursorMoves > MAX_CURSOR_MOVES) return "trust_no_reaction";
    const moved = await pressKeys(params, Array.from({ length: Math.abs(steps) }, () => (steps > 0 ? "down" : "up")));
    if (!moved) throw startupStopError("trust_press_failed", params.address, state);
    return null;
  }
  // Set before the key goes out: when sending fails it may still have arrived, so it is never pressed again.
  progress.confirmedAtMs = Date.now();
  if (!(await pressKeys(params, ["enter"]))) throw startupStopError("trust_press_failed", params.address, state);
  progress.confirmed = "directory";
  params.logger.info("work_group_trust_confirmed", { terminal: params.address, notice: "Confirmed the trust dialog of this directory once." });
  return null;
}

/** What to report when the time ran out on a look that is no reason to stop by itself. */
function stopAtDeadline(seen: Look, progress: Progress): StartupStop {
  if (progress.atTrustDialog) return progress.confirmedAtMs !== null ? "trust_no_reaction" : "trust_unsettled";
  return seen.kind === "waiting" ? seen.stop : "no_response";
}

/**
 * Waits until a freshly started program is past the dialogs it may open with. The trust dialog is confirmed, once, when
 * it is about exactly the place of this launch; every other dialog is left alone and ends the launch.
 * Returns what was confirmed, for whoever launched it to pass on, or null.
 */
export async function passStartupDialogs(params: StartupDialogParams): Promise<TrustConfirmed | null> {
  const progress: Progress = { confirmedAtMs: null, confirmed: null, cursorMoves: 0, suspected: null, missedLast: false, atTrustDialog: false };
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    const seen = await lookOnce(params, progress);
    if (seen.kind === "past") return progress.confirmed;
    const stop = seen.kind === "trust" ? await answerTrust(params, seen, progress) : seen.kind === "stopped" ? seen.stop : null;
    if (stop !== null && stop === progress.suspected) throw startupStopError(stop, params.address, seen.state);
    progress.suspected = stop;
    if (Date.now() + POLL_INTERVAL_MS > deadline) throw startupStopError(stop ?? stopAtDeadline(seen, progress), params.address, seen.state);
    await new Promise((resolve) => { setTimeout(resolve, POLL_INTERVAL_MS); });
  }
}
