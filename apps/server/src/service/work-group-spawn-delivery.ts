import type { AiProgramEntry } from "@orca-board/contract";
import { DescribedError, failureCode } from "../adapters/failure-code.ts";
import { extractHerdrRpcErrorKind } from "../adapters/herdr-actions.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrListResult, HerdrSendResult } from "../adapters/herdr-types.ts";

/** Same limit herdr-core itself uses when it starts a template and waits for it. */
const READY_TIMEOUT_MS = 60_000;
const START_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 500;

export interface SpawnDeliveryParams {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly address: string;
  readonly prompt: string;
  readonly program: Pick<AiProgramEntry, "id" | "statusReporting">;
}

interface Observed {
  /** What herdr-core reports, plus "exited", "unreported" (no status seen yet) and "unknown (<why>)". */
  readonly state: string;
  readonly turn: number;
}

type Observer = () => Promise<Observed>;

const NOT_LISTED = "unknown (terminal not listed)";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function isMachineConnected(listed: HerdrListResult, address: string): boolean {
  const slash = address.indexOf("/");
  if (slash < 0) return true;
  return listed.machines.some((machine) => machine.name === address.slice(0, slash) && machine.state === "connected");
}

/**
 * Looks at the terminal once. A failed look or a disconnected machine is not a verdict on the program: it reads
 * as "unknown" and the caller keeps polling until its deadline.
 */
async function lookOnce(params: SpawnDeliveryParams): Promise<Observed> {
  let listed: HerdrListResult;
  try {
    listed = await params.herdrClient.listTerminals(true);
  } catch (err: unknown) {
    return { state: `unknown (${failureCode(err)})`, turn: 0 };
  }
  const terminal = listed.terminals.find((item) => item.address === params.address);
  if (terminal === undefined) {
    return { state: isMachineConnected(listed, params.address) ? NOT_LISTED : "unknown (machine not connected)", turn: 0 };
  }
  if (terminal.state === "finished") return { state: "exited", turn: terminal.turn };
  const status = terminal.reported ? terminal.status?.state : undefined;
  return { state: status ?? "unreported", turn: terminal.turn };
}

/**
 * Two looks in a row without the terminal mean it was removed (its group was disbanded, say): that counts as exited.
 * A single one may just be a remote list that has not caught up with a fresh terminal.
 */
function createObserver(params: SpawnDeliveryParams): Observer {
  let missedLast = false;
  return async () => {
    const seen = await lookOnce(params);
    const missed = seen.state === NOT_LISTED;
    const removed = missed && missedLast;
    missedLast = missed;
    return removed ? { ...seen, state: "exited" } : seen;
  };
}

/** The task did not get through. What to do next depends on what the rollback leaves; see `deliveryNextStep`. */
export class SpawnDeliveryError extends DescribedError {}

interface DeliveryAftermath {
  readonly terminalStopped: boolean;
  readonly programId: string;
  readonly machine: string;
  /** The directory the program ran in, as it may be shown. */
  readonly directory?: string;
  /** That directory was created by this spawn and has been removed again. */
  readonly directoryRemoved: boolean;
}

/** How to find out what the program stopped at. The screen itself is never repeated: it may show accounts and paths. */
export function deliveryNextStep(after: DeliveryAftermath): string {
  if (!after.terminalStopped) {
    return "Before stopping it, look at that terminal on that machine to find where the program stopped, answer it, then retry the spawn.";
  }
  const safeDirectory = after.directory !== undefined && !after.directory.startsWith("/") ? after.directory : undefined;
  const where = safeDirectory === undefined ? " in the same directory" : ` in ${safeDirectory}`;
  const recreate = after.directoryRemoved ? " That directory has been deleted again, so create it first." : "";
  return `The terminal has been removed. On machine "${after.machine}", start AI program "${after.programId}" by hand${where} to find where it stops.${recreate} Answer it, then retry the spawn.`;
}

function deliveryError(params: SpawnDeliveryParams, headline: string, state: string): SpawnDeliveryError {
  return new SpawnDeliveryError(`${headline} Terminal ${params.address} state: ${state}.`);
}

/** herdr-core refused because the output has not settled yet: nothing was typed, so sending again is safe. */
function isStillStarting(err: unknown): boolean {
  return extractHerdrRpcErrorKind(err) === "unavailable" && err instanceof Error && err.message.includes("still starting");
}

/** Sends once; `null` means nothing was typed yet and the caller may try again. */
async function trySend(params: SpawnDeliveryParams, state: string): Promise<HerdrSendResult | null> {
  try {
    return await params.herdrDispatch.sendToTerminal({ terminal: params.address, text: params.prompt });
  } catch (err: unknown) {
    if (isStillStarting(err)) return null;
    throw deliveryError(params, `Could not confirm that the task was delivered: sending it failed (${failureCode(err)}).`, state);
  }
}

/** Waits until the program can take input, then sends the prompt exactly once. */
async function sendWhenReady(params: SpawnDeliveryParams, observe: Observer): Promise<HerdrSendResult> {
  const reportsStatus = params.program.statusReporting !== "unknown";
  const deadline = Date.now() + READY_TIMEOUT_MS;
  let stillStarting = false;
  for (;;) {
    const { state } = await observe();
    if (state === "exited" || (reportsStatus && (state === "blocked" || state === "error"))) {
      throw deliveryError(params, "The task was not delivered: the program cannot take input.", state);
    }
    if (!reportsStatus || state === "idle" || state === "done") {
      const sent = await trySend(params, state);
      if (sent !== null) return sent;
      stillStarting = true;
    }
    if (Date.now() + POLL_INTERVAL_MS > deadline) {
      const why = stillStarting ? "it was still starting (output not settled)" : "it was not ready for input";
      throw deliveryError(params, `The task was not delivered: after ${String(READY_TIMEOUT_MS / 1_000)}s ${why}.`, state);
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

async function confirmStarted(params: SpawnDeliveryParams, observe: Observer, sentTurn: number): Promise<void> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    const { state, turn } = await observe();
    if (state === "working" || turn > sentTurn) return;
    if (state === "exited" || Date.now() >= deadline) {
      throw deliveryError(params, "Could not confirm that the task was delivered: it was typed in, but the program did not start working.", state);
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

/**
 * Hands the prompt to a freshly spawned program and makes sure it was taken up; throws when it was not.
 * Returns a warning when the program never reports its status, so that delivery cannot be confirmed.
 */
export async function deliverSpawnPrompt(params: SpawnDeliveryParams): Promise<string | undefined> {
  const observe = createObserver(params);
  const sent = await sendWhenReady(params, observe);
  if (params.program.statusReporting === "unknown") {
    return `Task was sent, but delivery cannot be confirmed because AI program "${params.program.id}" does not report its status`;
  }
  if (sent.started === false) await confirmStarted(params, observe, sent.turn);
  return undefined;
}
