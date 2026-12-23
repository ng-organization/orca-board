import type { AiProgramEntry, TrustConfirmed } from "@orca-board/contract";
import { failureCode } from "../adapters/failure-code.ts";
import { extractHerdrRpcErrorKind } from "../adapters/herdr-actions.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { deliveryError, type DeliveryFailure } from "./work-group-launch-failure.ts";
import { deliverSpawnPrompt } from "./work-group-spawn-delivery.ts";
import { passStartupDialogs, readLaunchedState, type StartupDialogParams } from "./work-group-startup-dialogs.ts";

export interface FirstMessageParams extends StartupDialogParams {
  readonly program: Pick<AiProgramEntry, "id" | "adapter" | "statusReporting">;
  readonly prompt: string;
}

export interface FirstMessageOutcome {
  /** Set when a trust dialog was confirmed on the way; whoever launched it must be told. */
  readonly trustConfirmed?: TrustConfirmed;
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
}

/** The same port, noting how far sending got. */
function watchSending(dispatch: HerdrDispatchPort): WatchedSending {
  let reached: SendingReached = "nothing_sent";
  let failedWith: string | null = null;
  const port: HerdrDispatchPort = {
    runTerminal: (params) => dispatch.runTerminal(params),
    sendToTerminal: async (params) => {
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
  return { port, reached: () => reached, failedWith: () => failedWith };
}

function nameFailure(reached: SendingReached, state: string): DeliveryFailure {
  if (reached === "sent") return "not_started";
  if (reached === "send_failed") return "send_failed";
  return state === "exited" || state === "gone" ? "exited" : "not_ready";
}

/**
 * Gets the first message to a freshly started program, whoever started it: past its opening dialogs, sent once it takes
 * input, taken up. Throws a LaunchStoppedError otherwise; the caller then rolls back and reports it.
 */
export async function deliverFirstMessage(params: FirstMessageParams): Promise<FirstMessageOutcome> {
  const { herdrClient, address, prompt, program } = params;
  // A program that never reports its status gives no sign of being past its dialogs, so there is nothing to wait for.
  const trustConfirmed = program.statusReporting === "unknown" ? null : await passStartupDialogs(params);
  const sending = watchSending(params.herdrDispatch);
  let warning: string | undefined;
  try {
    warning = await deliverSpawnPrompt({ herdrClient, herdrDispatch: sending.port, address, prompt, program });
  } catch (err: unknown) {
    const state = await readLaunchedState(params);
    const failure = nameFailure(sending.reached(), state);
    params.logger.warn("work_group_first_message_failed", { terminal: address, step: failure, reason: sending.failedWith() ?? failureCode(err) });
    throw deliveryError(failure, address, state);
  }
  if (warning !== undefined) params.logger.warn("work_group_first_message_unconfirmed", { terminal: address, reason: warning });
  return trustConfirmed !== null ? { trustConfirmed } : {};
}
