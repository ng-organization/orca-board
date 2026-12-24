// 把换负责人期间漏掉的那些送给在岗的负责人：送不进去就再试，还不行就告诉对接是哪几件。条目本身还在组收件箱里。
import { setTimeout as sleep } from "node:timers/promises";
import { LIAISON_ROLE_ID, type WorkGroupInboxEntry } from "@orca-board/contract";
import { failureCode } from "../adapters/failure-code.ts";
import { tagEntryToAnswer } from "./work-group-asks.ts";
import type { LeadRelaunchDeps } from "./work-group-lead-relaunch-launch.ts";

const RETRY_DELAYS_MS = [200, 1_000] as const;

export interface HandoverMessage {
  readonly deps: Pick<LeadRelaunchDeps, "herdrClient" | "herdrDispatch">;
  readonly groupId: string;
  readonly leadAddress: string;
  readonly text: string;
  /** The entries the text carries. Empty when the inbox could not be read. */
  readonly missed: readonly WorkGroupInboxEntry[];
  readonly warn: (event: string, fields: Readonly<Record<string, unknown>>) => void;
}

/** `null` once sent; otherwise why the last attempt failed. */
async function sendWithRetries(message: HandoverMessage): Promise<string | null> {
  const send = (): Promise<string | null> => message.deps.herdrDispatch
    .sendToTerminal({ terminal: message.leadAddress, text: message.text })
    .then(() => null, (err: unknown) => failureCode(err));
  let failure = await send();
  for (const delay of RETRY_DELAYS_MS) {
    if (failure === null) return null;
    await sleep(delay);
    failure = await send();
  }
  return failure;
}

function describeMissed(entry: WorkGroupInboxEntry): string {
  const answered = entry.answer === undefined ? "" : ", answered";
  return `#${String(entry.seq)} ${entry.kind} from ${entry.from}${answered}${tagEntryToAnswer(entry)}`;
}

async function tellLiaisons(message: HandoverMessage): Promise<void> {
  const what = message.missed.length === 0
    ? "the latest entries, which could not be read either"
    : message.missed.map(describeMissed).join("; ");
  const text = `[orca:supervisor] lead_takeover_update_failed [${message.groupId}]: Lead "${message.leadAddress}" did not receive what reached `
    + `the group inbox while the lead was being replaced: ${what}. Pass them on to it.`;
  const listed = await message.deps.herdrClient.listTerminals(true);
  for (const liaison of listed.terminals.filter((t) => t.state === "live" && t.labels["orca.role"] === LIAISON_ROLE_ID)) {
    await message.deps.herdrDispatch.sendToTerminal({ terminal: liaison.address, text });
  }
}

export async function sendHandoverMessage(message: HandoverMessage): Promise<void> {
  const failure = await sendWithRetries(message);
  if (failure === null) return;
  message.warn("lead_takeover_update_send_failed", { groupId: message.groupId, reason: failure });
  // The lead has already changed hands either way: nothing here may undo or fail that.
  await tellLiaisons(message).catch((err: unknown) => {
    message.warn("lead_takeover_liaison_tell_failed", { groupId: message.groupId, reason: failureCode(err) });
  });
}
