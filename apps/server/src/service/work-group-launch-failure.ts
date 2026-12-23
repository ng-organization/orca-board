/**
 * How a failed launch is worded, for the reply and for the log. Only fixed sentences, an error kind, the terminal
 * address and its state: never screen text, raw error text or local paths (ADR 0032 §3.7).
 */
import { extractHerdrRpcErrorKind } from "../adapters/herdr-actions.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";

/** What a freshly started program can be stopped at. */
const STARTUP_STOPS = {
  trust_other_directory: "the program is stopped at a trust dialog whose directory does not match the one of this launch",
  trust_parent_directory:
    "the program is stopped at a trust dialog whose directory does not match the one of this launch: it covers a parent directory; start from the repository root, or confirm it once by hand",
  trust_unverified: "the program is stopped at a trust dialog whose directory could not be verified to match the one of this launch",
  trust_worktree:
    "the program is stopped at a trust dialog opened from a git worktree, which would trust the whole repository and is not confirmed automatically; confirm it once by hand",
  trust_home: "the program is stopped at a trust dialog that covers the home directory, which is never confirmed automatically",
  trust_unknown_wording: "the program is stopped at a trust dialog that asks for something other than trusting this directory",
  trust_press_failed: "the program is stopped at a trust dialog and the confirming key could not be sent",
  trust_no_reaction: "the program is stopped at a trust dialog that did not react to the confirmation",
  add_directory: "the program is stopped at a dialog that asks to add a directory",
  login: "the program is stopped at a login dialog",
  permission: "the program is stopped at a permission dialog",
  unrecognized: "the program is stopped at an unrecognized dialog",
  screen_unreadable: "the program is waiting for an answer, but its screen could not be read",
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

/** Why a call failed, without its own text. */
export function launchErrorKind(err: unknown): string {
  return extractHerdrRpcErrorKind(err) ?? "call_failed";
}

/** A launch that ended for a known reason; the message holds nothing that may not be shown. */
export class LaunchStoppedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LaunchStoppedError";
  }
}

export function startupStopError(stop: StartupStop, address: string, state: string, cause?: unknown): LaunchStoppedError {
  return new LaunchStoppedError(`The first message was not delivered: ${STARTUP_STOPS[stop]}. Terminal ${address} state: ${state}.`, { cause });
}

export function unconfirmedDeliveryError(address: string, state: string, cause: unknown): LaunchStoppedError {
  return new LaunchStoppedError(`The first message could not be confirmed as delivered. Terminal ${address} state: ${state}.`, { cause });
}

/** Runs one step of a launch; whatever it throws is reported as that step, with an error kind only. */
export async function runLaunchStep<T>(step: LaunchStep, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err: unknown) {
    if (err instanceof LaunchStoppedError) throw err;
    throw new LaunchStoppedError(`The launch failed: could not ${LAUNCH_STEPS[step]} (${launchErrorKind(err)}). Check herdr-core on that machine, then retry.`);
  }
}

async function isStillRunning(client: HerdrClientPort, address: string): Promise<boolean | null> {
  try {
    const { terminals } = await client.listTerminals(true);
    return terminals.some((terminal) => terminal.address === address && terminal.state === "live");
  } catch (err: unknown) {
    return err instanceof Error ? null : null;
  }
}

function nextStep(address: string, running: boolean | null): string {
  const open = `open terminal ${address}, answer what it asks there, then retry.`;
  const again = "start the same program by hand in the same directory on that machine, answer what it asks, then retry.";
  if (running === null) return `Whether the terminal was removed is unknown. If it is still running, ${open} Otherwise ${again}`;
  return running ? `The terminal is still running: ${open}` : `The terminal was removed: ${again}`;
}

/** Call after the rollback: what to do next depends on whether the terminal is really gone. Logs and returns the same text. */
export async function reportLaunchFailure(params: {
  readonly herdrClient: HerdrClientPort;
  readonly logger: ServerLogger;
  readonly err: unknown;
  readonly address: string | null;
}): Promise<string> {
  const { err, address } = params;
  const cause = err instanceof LaunchStoppedError ? err.message : `The launch failed (${launchErrorKind(err)}).`;
  const text = address === null ? cause : `${cause} ${nextStep(address, await isStillRunning(params.herdrClient, address))}`;
  params.logger.warn("work_group_launch_failed", { terminal: address, reason: text });
  return text;
}
