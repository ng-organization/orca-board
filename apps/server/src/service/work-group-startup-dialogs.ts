import { isDeepStrictEqual } from "node:util";
import type { AiProgramEntry, TrustConfirmed } from "@orca-board/contract";
import { failureCode } from "../adapters/failure-code.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrListResult, HerdrStatus } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import { startupStopError, type StartupStop } from "./work-group-launch-failure.ts";
import { readStartupDialog, type TrustDialogChoice } from "./work-group-startup-screen.ts";
import { judgeTrustDirectory, type LaunchPlace } from "./work-group-trust-directory.ts";

const START_TIMEOUT_MS = 60_000;
const REACTION_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 500;
const MAX_CURSOR_MOVES = 3;
/** How long the screen of a program that never reports its status has to stay the same before it counts as past. */
const UNREPORTING_SETTLE_MS = 1_500;

export interface StartupDialogParams {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly logger: ServerLogger;
  readonly projectResolver?: Pick<ProjectResolverPort, "resolveProject">;
  readonly address: string;
  readonly program: Pick<AiProgramEntry, "adapter" | "statusReporting">;
  readonly place: Omit<LaunchPlace, "cwd"> & { readonly cwd?: string };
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
  /** The screen without a dialog that a program without status has been showing, and since when. */
  settled: { readonly screen: string; readonly sinceMs: number } | null;
  terminalCwd: string | null;
  terminalProjectId: string | null;
}

function effectivePlace(
  params: StartupDialogParams,
  fallback?: { readonly cwd: string | null; readonly projectId: string | null },
): LaunchPlace {
  const projectId = params.place.projectId ?? fallback?.projectId ?? undefined;
  const projectResolver = params.place.projectResolver ?? params.projectResolver;
  return {
    ...params.place,
    cwd: params.place.cwd ?? fallback?.cwd ?? "",
    ...(projectId !== undefined ? { projectId } : {}),
    ...(projectResolver !== undefined ? { projectResolver } : {}),
  };
}

function classifyScreen(params: StartupDialogParams, status: HerdrStatus | null, screenLines: readonly string[]): Look {
  const state = status?.state ?? "unreported";
  const dialog = readStartupDialog({ adapter: params.program.adapter, status, screenLines });
  if (dialog?.kind === "trust") return { kind: "trust", state, choice: dialog.choice };
  if (dialog !== null && dialog.kind !== "unrecognized") return { kind: "stopped", state, stop: dialog.kind };
  if (status?.kind === "auth") return { kind: "stopped", state, stop: "login" };
  if (status?.kind === "permission") return { kind: "stopped", state, stop: "permission" };
  if (dialog === null && status !== null && status.state !== "blocked") return { kind: "past", state };
  return dialog !== null || status !== null ? { kind: "stopped", state, stop: "unrecognized" } : { kind: "waiting", state, stop: "no_response", screenRead: true };
}

/** What is on the screen now, without history; null lines when incomplete, or reason on read failure. */
async function readScreenLines(
  params: StartupDialogParams,
): Promise<
  | { readonly ok: true; readonly lines: readonly string[] | null }
  | { readonly ok: false; readonly reason: "screen_read_failed" }
> {
  try {
    const screen = await params.herdrClient.readTerminalScreen?.({ terminal: params.address });
    return { ok: true, lines: screen?.complete === true ? screen.text.split("\n") : null };
  } catch {
    return { ok: false, reason: "screen_read_failed" };
  }
}

async function listTerminalsOutcome(
  params: Pick<StartupDialogParams, "herdrClient">,
): Promise<{ readonly ok: true; readonly listed: HerdrListResult } | { readonly ok: false; readonly code: string }> {
  try {
    return { ok: true, listed: await params.herdrClient.listTerminals(true) };
  } catch (err: unknown) {
    return { ok: false, code: failureCode(err) };
  }
}

/** The state to name in a report: what the program says of itself, "unreported", "exited", "gone" from the list or "unknown". */
export async function readLaunchedState(params: Pick<StartupDialogParams, "herdrClient" | "address">): Promise<string> {
  const listRes = await listTerminalsOutcome(params);
  if (!listRes.ok) return `unknown (${listRes.code})`;
  const terminal = listRes.listed.terminals.find((item) => item.address === params.address);
  if (terminal === undefined) return "gone";
  if (terminal.state === "finished") return "exited";
  return (terminal.reported ? terminal.status?.state : undefined) ?? "unreported";
}

/** The same screen without a dialog for a while is all a program without status can show of being past its dialogs. */
function settle(params: StartupDialogParams, progress: Progress, screenLines: readonly string[], look: Look): Look {
  if (params.program.statusReporting !== "unknown" || look.kind !== "waiting") {
    progress.settled = null;
    return look;
  }
  const screen = screenLines.join("\n");
  if (progress.settled?.screen !== screen) progress.settled = { screen, sinceMs: Date.now() };
  return Date.now() - progress.settled.sinceMs >= UNREPORTING_SETTLE_MS ? { kind: "past", state: look.state } : look;
}

/** What it means that the screen could not be looked at; never that there is no dialog where a message would follow. */
function withoutScreen(params: StartupDialogParams, status: HerdrStatus | null): Look {
  const state = status?.state ?? "unreported";
  // Nothing is sent to a program that reports an error; the delivery reports it.
  if (status?.state === "error") return { kind: "past", state };
  const mayBeSentTo = status !== null ? status.state !== "blocked" : params.program.statusReporting === "unknown";
  // herdr-core always offers to read a screen; a port without that leaves nothing to wait for.
  if (mayBeSentTo && params.herdrClient.readTerminalScreen === undefined) return { kind: "past", state };
  const stop = status !== null || mayBeSentTo ? "screen_unreadable" : "no_response";
  return { kind: "waiting", state, stop, screenRead: false };
}

async function observe(params: StartupDialogParams, progress: Progress): Promise<Look> {
  const listRes = await listTerminalsOutcome(params);
  if (!listRes.ok) return { kind: "waiting", state: `unknown (${listRes.code})`, stop: "no_response", screenRead: false };
  const terminal = listRes.listed.terminals.find((item) => item.address === params.address);
  // A remote list may lag behind a fresh terminal once; missing twice means it is gone, which the delivery reports.
  const missedTwice = terminal === undefined && progress.missedLast;
  progress.missedLast = terminal === undefined;
  if (terminal === undefined) return missedTwice ? { kind: "past", state: "gone" } : { kind: "waiting", state: "unknown", stop: "no_response", screenRead: false };
  progress.terminalCwd = terminal.cwd;
  progress.terminalProjectId = terminal.labels["orca.project"] ?? null;
  if (terminal.state === "finished") return { kind: "past", state: "exited" };
  const status = terminal.reported ? (terminal.status ?? null) : null;
  // A working program is not sent to yet. After the confirmation the old dialog may still be on the screen.
  const busy = status?.state === "working";
  const confirmedAndOn = progress.confirmedAtMs !== null && status !== null && status.state !== "blocked" && status.state !== "error";
  if (status !== null && (busy || confirmedAndOn)) return { kind: "past", state: status.state };
  const screenRes = await readScreenLines(params);
  const screenLines = screenRes.ok ? screenRes.lines : null;
  if (screenLines === null) return withoutScreen(params, status);
  return settle(params, progress, screenLines, classifyScreen(params, status, screenLines));
}

async function lookOnce(params: StartupDialogParams, progress: Progress): Promise<Look> {
  const look = await observe(params, progress);
  if (look.kind !== "waiting" || look.screenRead) progress.atTrustDialog = look.kind === "trust";
  return look;
}

async function pressKeys(
  params: StartupDialogParams,
  keys: readonly string[],
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: "missing_sender" | "send_keys_failed" }> {
  if (params.herdrDispatch.sendTerminalKeys === undefined) {
    return { ok: false, reason: "missing_sender" };
  }
  try {
    await params.herdrDispatch.sendTerminalKeys({ terminal: params.address, keys });
    return { ok: true };
  } catch {
    return { ok: false, reason: "send_keys_failed" };
  }
}

function recordConfirmedTrust(params: StartupDialogParams, progress: Progress, choice: TrustDialogChoice): void {
  const scope: TrustConfirmed = choice.openedFromDirectory !== null ? "repository" : "directory";
  progress.confirmed = scope;
  const notice = scope === "repository"
    ? "Confirmed the trust dialog of the whole repository once."
    : "Confirmed the trust dialog of this directory once.";
  params.logger.info("work_group_trust_confirmed", { terminal: params.address, scope, notice });
}

/** Moves the cursor first and confirms only once the screen shows it on the consenting option, since the default one exits. */
async function answerTrust(params: StartupDialogParams, { choice, state }: Extract<Look, { kind: "trust" }>, progress: Progress): Promise<StartupStop | null> {
  if (progress.confirmedAtMs !== null) return Date.now() - progress.confirmedAtMs >= REACTION_TIMEOUT_MS ? "trust_no_reaction" : null;
  if (choice === null || choice.consentOptionIndex === null || choice.cursorOptionIndex === null) {
    return "trust_unknown_wording";
  }
  const place = effectivePlace(params, { cwd: progress.terminalCwd, projectId: progress.terminalProjectId });
  const refusal = await judgeTrustDirectory(params.herdrClient, place, choice);
  if (refusal !== null) return refusal;
  // Checking the directories took a while: press only when the very same dialog, cursor included, is still there.
  const now = await lookOnce(params, progress);
  if (now.kind !== "trust" || !isDeepStrictEqual(now.choice, choice)) return null;
  const steps = choice.consentOptionIndex - choice.cursorOptionIndex;
  if (steps !== 0) {
    progress.cursorMoves += 1;
    if (progress.cursorMoves > MAX_CURSOR_MOVES) return "trust_no_reaction";
    const moved = await pressKeys(params, Array.from({ length: Math.abs(steps) }, () => (steps > 0 ? "down" : "up")));
    if (!moved.ok) throw startupStopError("trust_press_failed", params.address, state);
    return null;
  }
  // Set before the key goes out: when sending fails it may still have arrived, so it is never pressed again.
  progress.confirmedAtMs = Date.now();
  if (!(await pressKeys(params, ["enter"])).ok) throw startupStopError("trust_press_failed", params.address, state);
  recordConfirmedTrust(params, progress, choice);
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
  const progress: Progress = {
    confirmedAtMs: null, confirmed: null, cursorMoves: 0, suspected: null, missedLast: false,
    atTrustDialog: false, settled: null, terminalCwd: null, terminalProjectId: null,
  };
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

async function resolveFallbackPlace(params: StartupDialogParams): Promise<LaunchPlace> {
  if (params.place.cwd !== undefined && params.place.projectId !== undefined) return effectivePlace(params);
  const listRes = await listTerminalsOutcome(params);
  const terminal = listRes.ok ? listRes.listed.terminals.find((item) => item.address === params.address) : undefined;
  return effectivePlace(params, { cwd: terminal?.cwd ?? null, projectId: terminal?.labels["orca.project"] ?? null });
}

/**
 * The last look right before a message goes out, whatever the program says of itself: a dialog may have opened since it
 * was past the others. After a confirmation the old dialog may still be shown, so a trust dialog that is still about the
 * directory of this launch is let through; anything else stops it, as ever.
 */
export async function findDialogBeforeSending(params: StartupDialogParams, confirmed: boolean): Promise<StartupStop | null> {
  if (params.herdrClient.readTerminalScreen === undefined) return null;
  const screenRes = await readScreenLines(params);
  const screenLines = screenRes.ok ? screenRes.lines : null;
  if (screenLines === null) return "screen_unreadable";
  const dialog = readStartupDialog({ adapter: params.program.adapter, status: null, screenLines });
  if (dialog === null) return null;
  if (confirmed && dialog.kind === "trust" && dialog.choice !== null) {
    const place = await resolveFallbackPlace(params);
    if ((await judgeTrustDirectory(params.herdrClient, place, dialog.choice)) === null) return null;
  }
  return dialog.kind === "trust" || dialog.kind === "trust_contradicted" ? "trust_late" : dialog.kind;
}
