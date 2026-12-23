import type { AiProgramEntry, StartSideTaskInput, TrustConfirmed } from "@orca-board/contract";
import { failureCode } from "../adapters/failure-code.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrRunParams, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { deliverFirstMessage } from "./work-group-first-message.ts";
import { LaunchStoppedError, reportLaunchFailure, runLaunchStep } from "./work-group-launch-failure.ts";
import { runSafeRollback } from "./work-group-launch-rollback.ts";
import { stopMemberTerminal } from "./work-group-roster-ops.ts";
import type { LaunchPlace } from "./work-group-trust-directory.ts";

/** herdr-core takes 1-32 of a-z 0-9 - _ . as a terminal name. */
const MAX_TERMINAL_NAME = 32;
const NAME_SUFFIX_LENGTH = 6;

/** By role id, never by display name; the end of the side id keeps two side tasks of one role apart. */
export function sideTerminalName(roleId: string, sideId: string): string {
  return `${roleId.slice(0, MAX_TERMINAL_NAME - NAME_SUFFIX_LENGTH - 1)}-${sideId.slice(-NAME_SUFFIX_LENGTH)}`;
}

export function buildSideTaskPrompt(input: StartSideTaskInput, outputFile: string, marker: string): string {
  return [
    `# Side Task: ${input.purpose}`,
    "",
    input.prompt,
    "",
    `Write your final conclusion to: ${outputFile}`,
    `End the file on its last non-empty line with exactly: ${marker}`,
    "",
  ].join("\n");
}

export interface SideTerminalLaunch {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly logger: ServerLogger;
  readonly program: Pick<AiProgramEntry, "id" | "adapter" | "statusReporting">;
  readonly run: HerdrRunParams;
  readonly prompt: string;
  readonly place: LaunchPlace;
}

export interface LaunchedSideTerminal {
  readonly terminal: HerdrTerminal;
  readonly trustConfirmed?: TrustConfirmed;
  readonly warning?: string;
}

/** A program without status shows nothing of having taken the task up; whoever asked for it has to be told. */
function unconfirmedWarning(program: SideTerminalLaunch["program"]): { readonly warning?: string } {
  if (program.statusReporting !== "unknown") return {};
  return { warning: `Task was sent, but delivery cannot be confirmed because AI program "${program.id}" does not report its status` };
}

/**
 * Starts the terminal and gets the task to the program in it. Throws unless the program took it up, with the terminal
 * stopped first; `onStarted` tells the caller which one that was, for its report.
 */
export async function launchSideProgram(params: SideTerminalLaunch, onStarted: (address: string) => void): Promise<LaunchedSideTerminal> {
  const { herdrDispatch, logger } = params;
  const terminal = await runLaunchStep("start_terminal", () => herdrDispatch.runTerminal(params.run));
  onStarted(terminal.address);
  try {
    const outcome = await deliverFirstMessage({ ...params, address: terminal.address });
    return { terminal, ...outcome, ...unconfirmedWarning(params.program) };
  } catch (err: unknown) {
    await runSafeRollback(logger, "work_group_side_rollback_terminal_failed", "terminal", () => stopMemberTerminal(herdrDispatch, terminal.address));
    throw err;
  }
}

/** A step that puts the side directories and files in place did not work; thrown on as it is, with what to do next. */
class SideDirStopped extends LaunchStoppedError {}

/**
 * For the steps of work-group-side-role-dir.ts and of the default directory only: their messages are fixed words with a
 * step, a machine and an exit code, so they are kept. Never wrap anything else in it.
 */
export async function runSideDirStep<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err: unknown) {
    if (err instanceof LaunchStoppedError || err instanceof AggregateError || !(err instanceof Error)) throw err;
    throw new SideDirStopped(`${err.message}. Check that machine, then retry.`, "nothing");
  }
}

interface FailedSideLaunch {
  readonly stopped: LaunchStoppedError;
  readonly leftovers: readonly string[];
}

/** An AggregateError means the role directory could not be removed either; why the launch stopped is the first of it. */
function failedLaunchOf(err: unknown): FailedSideLaunch | null {
  if (err instanceof LaunchStoppedError) return { stopped: err, leftovers: [] };
  if (!(err instanceof AggregateError)) return null;
  const first: unknown = err.errors[0];
  return first instanceof LaunchStoppedError ? { stopped: first, leftovers: ["role directory"] } : null;
}

/**
 * The words for a side task that did not start, after everything was rolled back. Null for a failed directory step: its
 * message is already fit to be shown and the caller passes it on. Nothing else is ever passed on as it is.
 */
export async function reportSideFailure(params: {
  readonly herdrClient: HerdrClientPort;
  readonly logger: ServerLogger;
  readonly err: unknown;
  readonly address: string | null;
}): Promise<string | null> {
  if (params.err instanceof SideDirStopped) return null;
  const failed = failedLaunchOf(params.err) ?? {
    stopped: new LaunchStoppedError(`The launch failed (${failureCode(params.err)}). Check herdr-core on that machine, then retry.`, "nothing"),
    leftovers: [],
  };
  return reportLaunchFailure({ ...params, err: failed.stopped, leftovers: failed.leftovers });
}
