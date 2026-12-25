import type { AiProgramEntry, TrustConfirmed } from "@orca-board/contract";
import { failureCode } from "../adapters/failure-code.ts";
import { extractHerdrRpcErrorKind } from "../adapters/herdr-actions.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { deliveryError, startupStopError, type DeliveryFailure, type LaunchStoppedError } from "./work-group-launch-failure.ts";
import { deliverSpawnPrompt } from "./work-group-spawn-delivery.ts";
import { findDialogBeforeSending, passStartupDialogs, readLaunchedState, type StartupDialogParams } from "./work-group-startup-dialogs.ts";

export interface FirstMessageParams extends StartupDialogParams {
  readonly program: Pick<AiProgramEntry, "id" | "adapter" | "statusReporting">;
  readonly prompt: string;
}

export interface FirstMessageOutcome {
  /** Set when a trust dialog was confirmed on the way; whoever launched it must be told. */
  readonly trustConfirmed?: TrustConfirmed;
}

export interface MemberFirstMessageOutcome extends FirstMessageOutcome {
  readonly warning?: string;
}

/** herdr-core refuses while the output of a program has not settled; nothing was typed then. */
function isRefusedAsStarting(err: unknown): boolean {
  return extractHerdrRpcErrorKind(err) === "unavailable" && err instanceof Error && err.message.includes("still starting");
}

type SendingReached = "nothing_sent" | "send_failed" | "sent";

interface WatchedSending {
  readonly port: HerdrDispatchPort;
  readonly reached: () => SendingReached;
  /** Why the last attempt failed, as a known code; null when it did not. The delivery rewraps the error, which loses it. */
  readonly failedWith: () => string | null;
  /** Set when nothing was sent because a dialog was in the way. */
  readonly stoppedAt: () => LaunchStoppedError | null;
}

function lookBeforeSend(params: StartupDialogParams, confirmed: boolean): () => Promise<LaunchStoppedError | null> {
  return async () => {
    const stop = await findDialogBeforeSending(params, confirmed);
    return stop === null ? null : startupStopError(stop, params.address, await readLaunchedState(params));
  };
}

/** The same port, looking for a dialog before each send and noting how far sending got. */
function watchSending(dispatch: HerdrDispatchPort, lookForDialog: () => Promise<LaunchStoppedError | null>): WatchedSending {
  let stoppedAt: LaunchStoppedError | null = null;
  let reached: SendingReached = "nothing_sent";
  let failedWith: string | null = null;
  const port: HerdrDispatchPort = {
    runTerminal: (params) => dispatch.runTerminal(params),
    sendToTerminal: async (params) => {
      stoppedAt = await lookForDialog();
      if (stoppedAt !== null) throw stoppedAt;
      try {
        const result = await dispatch.sendToTerminal(params);
        reached = "sent";
        failedWith = null;
        return result;
      } catch (err: unknown) {
        failedWith = failureCode(err);
        if (!isRefusedAsStarting(err)) reached = "send_failed";
        throw err;
      }
    },
  };
  return { port, reached: () => reached, failedWith: () => failedWith, stoppedAt: () => stoppedAt };
}

function nameFailure(reached: SendingReached, state: string): DeliveryFailure {
  if (reached === "sent") return "not_started";
  if (reached === "send_failed") return "send_failed";
  return state === "exited" || state === "gone" ? "exited" : "not_ready";
}

/**
 * Gets the first message to a freshly spawned group member: past its opening dialogs, sent once it takes input, taken up.
 * Keeps `deliverSpawnPrompt`'s own delivery failure wording while rethrowing any `LaunchStoppedError` from a dialog.
 */
export async function deliverMemberFirstMessage(params: FirstMessageParams): Promise<MemberFirstMessageOutcome> {
  const { herdrClient, address, prompt, program } = params;
  const trustConfirmed = await passStartupDialogs(params);
  const sending = watchSending(params.herdrDispatch, lookBeforeSend(params, trustConfirmed !== null));
  const warning = await deliverSpawnPrompt({ herdrClient, herdrDispatch: sending.port, address, prompt, program }).catch((err: unknown) => {
    const stopped = sending.stoppedAt();
    throw stopped ?? err;
  });
  return {
    ...(warning !== undefined ? { warning } : {}),
    ...(trustConfirmed !== null ? { trustConfirmed } : {}),
  };
}

/**
 * Gets the first message to a freshly started program, whoever started it: past its opening dialogs, sent once it takes
 * input, taken up. Throws a LaunchStoppedError otherwise; the caller then rolls back and reports it.
 */
export async function deliverFirstMessage(params: FirstMessageParams): Promise<FirstMessageOutcome> {
  const { herdrClient, address, prompt, program } = params;
  const trustConfirmed = await passStartupDialogs(params);
  const sending = watchSending(params.herdrDispatch, lookBeforeSend(params, trustConfirmed !== null));
  let warning: string | undefined;
  try {
    warning = await deliverSpawnPrompt({ herdrClient, herdrDispatch: sending.port, address, prompt, program });
  } catch (err: unknown) {
    const stopped = sending.stoppedAt();
    if (stopped !== null) throw stopped;
    const state = await readLaunchedState(params);
    const failure = nameFailure(sending.reached(), state);
    params.logger.warn("work_group_first_message_failed", { terminal: address, step: failure, reason: sending.failedWith() ?? failureCode(err) });
    throw deliveryError(failure, address, state);
  }
  if (warning !== undefined) params.logger.warn("work_group_first_message_unconfirmed", { terminal: address, reason: warning });
  return trustConfirmed !== null ? { trustConfirmed } : {};
}
