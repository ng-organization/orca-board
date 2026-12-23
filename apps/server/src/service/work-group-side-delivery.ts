import type { AiProgramEntry, TrustConfirmed } from "@orca-board/contract";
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
    return { terminal, ...await deliverFirstMessage({ ...params, address: terminal.address }) };
  } catch (err: unknown) {
    await runSafeRollback(logger, "work_group_side_rollback_terminal_failed", "terminal", () => stopMemberTerminal(herdrDispatch, terminal.address));
    throw err;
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
 * The words for a side task that did not start, after everything was rolled back. Null when `err` is not one of a
 * launch step; its message is then already fit to be shown and the caller passes it on.
 */
export async function reportSideFailure(params: {
  readonly herdrClient: HerdrClientPort;
  readonly logger: ServerLogger;
  readonly err: unknown;
  readonly address: string | null;
}): Promise<string | null> {
  const failed = failedLaunchOf(params.err);
  if (failed === null) return null;
  return reportLaunchFailure({ ...params, err: failed.stopped, leftovers: failed.leftovers });
}
