import type { AiProgramEntry, TrustConfirmed } from "@orca-board/contract";
import { unconfirmedDeliveryError } from "./work-group-launch-failure.ts";
import { deliverSpawnPrompt } from "./work-group-spawn-delivery.ts";
import { passStartupDialogs, readLaunchedState, type StartupDialogParams } from "./work-group-startup-dialogs.ts";

export interface FirstMessageParams extends StartupDialogParams {
  readonly program: Pick<AiProgramEntry, "id" | "adapter" | "statusReporting">;
  readonly prompt: string;
}

export interface FirstMessageOutcome {
  /** Set when a trust dialog was confirmed on the way; whoever launched it must be told. */
  readonly trustConfirmed?: TrustConfirmed;
  /** Set when the program does not report whether it took the message up. */
  readonly warning?: string;
}

/**
 * Gets the first message to a freshly started program, whoever started it: past its opening dialogs, sent once it takes
 * input, taken up. Throws a LaunchStoppedError otherwise; the caller then rolls back and reports it.
 */
export async function deliverFirstMessage(params: FirstMessageParams): Promise<FirstMessageOutcome> {
  const { herdrClient, herdrDispatch, address, prompt, program } = params;
  // A program that never reports its status gives no sign of being past its dialogs, so there is nothing to wait for.
  const trustConfirmed = program.statusReporting === "unknown" ? null : await passStartupDialogs(params);
  try {
    const warning = await deliverSpawnPrompt({ herdrClient, herdrDispatch, address, prompt, program });
    return { ...(trustConfirmed !== null ? { trustConfirmed } : {}), ...(warning !== undefined ? { warning } : {}) };
  } catch (err: unknown) {
    const state = await readLaunchedState(params);
    throw unconfirmedDeliveryError(address, state, err);
  }
}
