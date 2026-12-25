/**
 * How a failed launch is worded, for the reply and for the log. Only fixed sentences, an error kind, the terminal
 * address and its state: never screen text, raw error text or local paths (ADR 0032 §3.7).
 */
import { failureCode } from "../adapters/failure-code.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { SpawnDeliveryError } from "./work-group-spawn-delivery.ts";

/** What a freshly started program can be stopped at. */
const STARTUP_STOPS = {
  trust_other_directory: "the program is stopped at a trust dialog whose directory does not match the one of this launch",
  trust_parent_directory:
    "the program is stopped at a trust dialog whose directory does not match the one of this launch: it covers a parent directory; start from the repository root, or confirm it once by hand",
  trust_unverified: "the program is stopped at a trust dialog whose directory could not be verified to match the one of this launch",
  trust_worktree:
    "the program is stopped at a trust dialog opened from a git worktree whose repository project could not be verified; confirm it once by hand",
  trust_other_project:
    "the program is stopped at a trust dialog opened from a git worktree whose repository does not match the project of this launch",
  trust_home: "the program is stopped at a trust dialog that covers the home directory, which is never confirmed automatically",
  trust_unknown_wording: "the program is stopped at a trust dialog that has a wording or layout that cannot be confirmed automatically",
  trust_contradicted:
    "the program is stopped at what looks like a trust dialog, but the status it reports does not say so, so it was not confirmed automatically",
  trust_late: "the program is stopped at a trust dialog that showed up just before the message was to be sent, so it was not confirmed automatically",
  trust_press_failed: "the program is stopped at a trust dialog and the confirming key could not be sent",
  trust_no_reaction: "the program is stopped at a trust dialog that did not react to the confirmation",
  trust_unsettled: "the program is stopped at a trust dialog that kept changing or could not be read in full, so it was not confirmed automatically",
  add_directory: "the program is stopped at a dialog that asks to add a directory",
  login: "the program is stopped at a login dialog",
  permission: "the program is stopped at a permission dialog",
  unrecognized: "the program is stopped at an unrecognized dialog",
  screen_unreadable: "the screen of the program could not be read, so whether a dialog is open is unknown",
  no_response: "the program did not respond in time",
} as const;
export type StartupStop = keyof typeof STARTUP_STOPS;

const LAUNCH_STEPS = {
  prepare: "prepare the terminals and records",
  stage_files: "put the role files in place",
  start_terminal: "start the terminal",
  record: "record the launched role",
} as const;
type LaunchStep = keyof typeof LAUNCH_STEPS;

/** What reaching the first message can fail at once no dialog is in the way. */
const DELIVERY_FAILURES = {
  not_ready: "The first message was not sent: the program did not become ready for input in time",
  exited: "The first message was not sent: the program exited before it could take input",
  send_failed: "Sending the first message failed, and whether it arrived could not be confirmed",
  not_started: "The first message was sent, but the program could not be confirmed to have started working on it",
} as const;
export type DeliveryFailure = keyof typeof DELIVERY_FAILURES;

/** What there is to see at the terminal of a failed launch: a dialog to answer, how the program does, or nothing. */
type WorthSeeing = "dialog" | "program" | "nothing";

/** A launch that ended for a known reason; the message holds nothing that may not be shown. */
export class LaunchStoppedError extends SpawnDeliveryError {
  readonly worthSeeing: WorthSeeing;
  constructor(message: string, worthSeeing: WorthSeeing) {
    super(message);
    this.name = "LaunchStoppedError";
    this.worthSeeing = worthSeeing;
  }
}

export function startupStopError(stop: StartupStop, address: string, state: string): LaunchStoppedError {
  const message = `The first message was not delivered: ${STARTUP_STOPS[stop]}. Terminal ${address} state: ${state}.`;
  return new LaunchStoppedError(message, stop === "no_response" ? "program" : "dialog");
}

export function deliveryError(failure: DeliveryFailure, address: string, state: string): LaunchStoppedError {
  return new LaunchStoppedError(`${DELIVERY_FAILURES[failure]}. Terminal ${address} state: ${state}.`, state === "blocked" ? "dialog" : "program");
}

/** Runs one step of a launch; whatever it throws is reported as that step, with an error kind only. */
export async function runLaunchStep<T>(step: LaunchStep, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err: unknown) {
    if (err instanceof LaunchStoppedError) throw err;
    throw new LaunchStoppedError(`The launch failed: could not ${LAUNCH_STEPS[step]} (${failureCode(err)}). Check herdr-core on that machine, then retry.`, "nothing");
  }
}

async function isStillRunning(
  client: HerdrClientPort,
  address: string,
): Promise<{ readonly ok: true; readonly running: boolean } | { readonly ok: false; readonly reason: "list_terminals_failed" }> {
  try {
    const { terminals } = await client.listTerminals(true);
    return {
      ok: true,
      running: terminals.some((terminal) => terminal.address === address && terminal.state === "live"),
    };
  } catch {
    return { ok: false, reason: "list_terminals_failed" };
  }
}

const AT_TERMINAL: Readonly<Record<WorthSeeing, string>> = {
  dialog: "answer what it asks there, close it, then retry.",
  program: "see what it is doing, close it, then retry.",
  nothing: "close it, then retry.",
};
const BY_HAND: Readonly<Record<WorthSeeing, string>> = {
  dialog: "start the same program by hand in the same directory on that machine, answer what it asks, then retry.",
  program: "start the same program by hand in the same directory on that machine to see whether it comes up, then retry.",
  nothing: "retry.",
};

function nextStep(address: string, running: boolean | null, worthSeeing: WorthSeeing): string {
  const open = `open terminal ${address}, ${AT_TERMINAL[worthSeeing]}`;
  if (running === null) return `Whether the terminal was removed is unknown. If it is still running, ${open} Otherwise ${BY_HAND[worthSeeing]}`;
  return running ? `The terminal is still running: ${open}` : `The terminal was removed: ${BY_HAND[worthSeeing]}`;
}

/** Call after the rollback: what to do next depends on whether the terminal is really gone. Logs and returns the same text. */
export async function reportLaunchFailure(params: {
  readonly herdrClient: HerdrClientPort;
  readonly logger: ServerLogger;
  readonly err: unknown;
  readonly address: string | null;
  /** What the rollback could not remove, in fixed words. */
  readonly leftovers: readonly string[];
}): Promise<string> {
  const { err, address, leftovers } = params;
  const stopped = err instanceof LaunchStoppedError ? err : new LaunchStoppedError(`The launch failed (${failureCode(err)}).`, "nothing");
  let runningStep: readonly string[] = [];
  if (address !== null) {
    const probe = await isStillRunning(params.herdrClient, address);
    runningStep = [nextStep(address, probe.ok ? probe.running : null, stopped.worthSeeing)];
  }
  const text = [
    stopped.message,
    ...runningStep,
    ...(leftovers.length > 0 ? [`Cleanup was incomplete, left behind: ${leftovers.join(", ")}; check that machine before retrying.`] : []),
  ].join(" ");
  params.logger.warn("work_group_launch_failed", { terminal: address, reason: text });
  return text;
}
