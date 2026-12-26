import type { ContractOutputs, WorkGroupInboxEntry } from "@orca-board/contract";
import { extractHerdrRpcErrorKind } from "../adapters/herdr-actions.ts";
import type { ServicePartDeps } from "./service-parts.ts";
import type { WorkGroupResult, WorkGroupServiceError } from "./work-group-access.ts";
import {
  clearPending, movePendingToSupersededUnsent, recordAnswer, replacePendingWithUnsent,
  type InboxAnswer,
} from "./work-group-answer-store.ts";
import {
  findLiaison, findRecipient, projectOfAsk,
  type AnswerRecipient, type AskInInbox, type TerminalsNow,
} from "./work-group-answer-target.ts";
import { runInAskLane } from "./work-group-ask-lane.ts";
import { readInbox, type InboxGroupId } from "./work-group-asks-read.ts";
import { pushInboxChanged } from "./work-group-inbox-changes.ts";
import { buildMachineLookupFromViews, resolveTerminalRef } from "./work-group-terminal-address.ts";

export type AnswerDeliveryDeps = Pick<
  ServicePartDeps, "herdrClient" | "herdrDispatch" | "boardService" | "store" | "eventBus" | "logger" | "now"
>;

export type FoundRecipient = Extract<AnswerRecipient, { readonly status: "found" }> & { readonly viaLiaison: boolean };
export interface OpenAsk extends AskInInbox {
  readonly now: TerminalsNow;
  readonly by: InboxAnswer["by"];
  readonly recipient: FoundRecipient | null;
}
type AnswerOutput = ContractOutputs["workGroups"]["answer"];

export const unavailableError = (message: string): WorkGroupServiceError => ({ ok: false, code: "BACKEND_UNAVAILABLE", message });

/** Error messages may quote what was being sent or written, so only the kind of error goes into the log. */
export function describeAnswerError(err: unknown): { readonly errorName: string; readonly errorKind: string | null } {
  return { errorName: err instanceof Error ? err.name : typeof err, errorKind: extractHerdrRpcErrorKind(err) ?? null };
}

export async function readTerminalsNow(deps: AnswerDeliveryDeps): Promise<TerminalsNow> {
  const listed = await deps.herdrClient.listTerminals(true);
  const machineCtx = buildMachineLookupFromViews({
    boardService: deps.boardService, store: deps.store, machines: listed.machines, nowIso: deps.now().toISOString(),
  });
  return { terminals: listed.terminals, machineCtx };
}

export function latestAskVersion({ inbox, entry }: AskInInbox): WorkGroupInboxEntry {
  const seen = new Set<string>();
  let latest = entry;
  while (latest.supersededBy !== undefined && !seen.has(latest.id)) {
    seen.add(latest.id);
    const next = inbox.entries.find((item) => item.id === latest.supersededBy);
    if (next === undefined) break;
    latest = next;
  }
  return latest;
}

export function resolveAnswerTarget(now: TerminalsNow, ask: AskInInbox, toLiaison: boolean):
  | { readonly status: "found"; readonly recipient: FoundRecipient }
  | { readonly status: "machine_offline" }
  | { readonly status: "nobody" } {
  if (toLiaison) {
    const liaison = findLiaison(now, projectOfAsk(ask));
    if (liaison === null) return { status: "nobody" };
    return {
      status: "found",
      recipient: {
        status: "found",
        address: liaison.address,
        terminalId: resolveTerminalRef(liaison.address, now.machineCtx).terminalId,
        askerClosed: true,
        viaLiaison: true,
      },
    };
  }
  const found = findRecipient(now, ask);
  return found.status === "found" ? { status: "found", recipient: { ...found, viaLiaison: false } } : found;
}

function describeQuestion({ inbox, entry }: AskInInbox, answer: string): string {
  return [`[orca:answer] [${inbox.groupId}] ${entry.id}`, `Question: ${entry.ask?.question ?? entry.summary}`, `Answer: ${answer}`].join("\n");
}

function composeAnswer(ask: OpenAsk, recipient: FoundRecipient, text: string): string {
  const message = describeQuestion(ask, text);
  if (!recipient.viaLiaison && !recipient.askerClosed) return message;
  const asker = resolveTerminalRef(ask.entry.from, ask.now.machineCtx).terminalId;
  return recipient.viaLiaison
    ? `${message}\nForwarded to you as liaison; the original question was from ${asker}.`
    : `${message}\nThe AI that asked this (${asker}) has closed, so the answer comes to you instead. Please take it from here.`;
}

export function composeCheckMessage(ask: AskInInbox): string {
  return [
    `[orca:check] [${ask.inbox.groupId}] ${ask.entry.id}`,
    `Question: ${ask.entry.ask?.question ?? ask.entry.summary}`,
    "Please check if this was already answered in your terminal.",
    `If answered: orca work-group answer ${ask.entry.id} "<what was answered>" --received`,
    `If not found: orca work-group answer ${ask.entry.id} "<where you checked>" --not-found`,
  ].join("\n");
}

type CopyResult = { readonly ok: true } | { readonly ok: false; readonly reason: "skipped" | "send_failed" };

async function copyToLiaison(deps: AnswerDeliveryDeps, ask: OpenAsk, text: string): Promise<CopyResult> {
  if (ask.by.kind !== "owner" || ask.recipient === null || ask.recipient.viaLiaison) return { ok: false, reason: "skipped" };
  const liaison = findLiaison(ask.now, projectOfAsk(ask));
  if (liaison === null || liaison.address === ask.recipient.address) return { ok: false, reason: "skipped" };
  try {
    await deps.herdrDispatch.sendToTerminal({
      terminal: liaison.address,
      text: `${describeQuestion(ask, text)}\nFor your information: the owner answered this and ${ask.recipient.terminalId} has received it.`,
    });
    return { ok: true };
  } catch (err: unknown) {
    deps.logger.warn("work_group_answer_copy_failed", { groupId: ask.inbox.groupId, terminal: liaison.address, ...describeAnswerError(err) });
    return { ok: false, reason: "send_failed" };
  }
}

/** First sent, then recorded: dying in between means the answer is given twice, never that it is lost. */
export async function sendThenRecord(deps: AnswerDeliveryDeps, ask: OpenAsk, text: string): Promise<WorkGroupResult<AnswerOutput>> {
  const { inbox: { groupId }, entry, recipient } = ask;
  if (recipient !== null) {
    try {
      await deps.herdrDispatch.sendToTerminal({ terminal: recipient.address, text: composeAnswer(ask, recipient, text) });
    } catch (err: unknown) {
      deps.logger.warn("work_group_answer_send_failed", { groupId, entryId: entry.id, terminal: recipient.address, ...describeAnswerError(err) });
      return unavailableError(`The answer could not be delivered to ${recipient.terminalId}. The entry still counts as unanswered.`);
    }
  }
  const copiedToLiaison = (await copyToLiaison(deps, ask, text)).ok;
  const notRecorded = unavailableError(recipient === null
    ? "The answer could not be recorded. The entry still counts as unanswered."
    : `The answer reached ${recipient.terminalId} but could not be recorded, so the entry still counts as unanswered. Answering again sends it a second time.`);
  try {
    const answered = await recordAnswer(deps, groupId, entry.id, {
      at: deps.now().toISOString(), by: ask.by, text,
      via: recipient === null ? "received" : "sent",
      deliveredTo: recipient?.terminalId ?? null,
      viaLiaison: recipient?.viaLiaison ?? false,
      copiedToLiaison,
    });
    return answered === null ? notRecorded : { ok: true, output: { status: "answered", entry: answered } };
  } catch (err: unknown) {
    deps.logger.warn("work_group_answer_record_failed", { groupId, entryId: entry.id, ...describeAnswerError(err) });
    return notRecorded;
  }
}

async function readDueState(
  deps: AnswerDeliveryDeps,
  groupId: InboxGroupId,
  entryId: string,
): Promise<
  | { readonly ok: true; readonly now: TerminalsNow; readonly read: Awaited<ReturnType<typeof readInbox>> }
  | { readonly ok: false; readonly reason: "read_failed" }
> {
  try {
    const [now, read] = await Promise.all([readTerminalsNow(deps), readInbox(deps, groupId)]);
    return { ok: true, now, read };
  } catch (err: unknown) {
    deps.logger.warn("work_group_answer_due_read_failed", { groupId, entryId, ...describeAnswerError(err) });
    return { ok: false, reason: "read_failed" };
  }
}

/** Delivers a due `pending` entry after re-reading terminals and inbox inside the ask lane. */
export async function deliverDuePending(
  deps: AnswerDeliveryDeps,
  groupId: InboxGroupId,
  entryId: string,
  scheduleRetry: () => void,
): Promise<void> {
  await runInAskLane(deps.herdrClient, groupId, entryId, async () => {
    const loaded = await readDueState(deps, groupId, entryId);
    if (!loaded.ok) { scheduleRetry(); return; }
    const { now, read } = loaded;
    if (read.status === "unreadable") { scheduleRetry(); return; }
    if (read.status === "no_group") return;
    const entry = read.inbox.entries.find((item) => item.id === entryId);
    const pending = entry?.pending;
    if (entry === undefined || pending === undefined) return;
    const ask: AskInInbox = { inbox: read.inbox, entry };
    if (entry.answer !== undefined) { await clearPending(deps, groupId, entryId); return; }
    if (entry.supersededBy !== undefined || (entry.ask?.version ?? 1) !== pending.version) {
      const latest = latestAskVersion(ask);
      await movePendingToSupersededUnsent(deps, groupId, entryId, latest.id, { text: pending.text, acceptedAt: pending.acceptedAt, reason: "question_changed" });
      pushInboxChanged(deps, { projectId: projectOfAsk(ask), groupId });
      return;
    }
    const target = resolveAnswerTarget(now, ask, pending.toLiaison);
    if (target.status !== "found") {
      await replacePendingWithUnsent(deps, groupId, entryId, { text: pending.text, acceptedAt: pending.acceptedAt, reason: "nobody_left" });
      pushInboxChanged(deps, { projectId: projectOfAsk(ask), groupId });
      return;
    }
    const open: OpenAsk = { ...ask, now, by: pending.by, recipient: target.recipient };
    const sent = await sendThenRecord(deps, open, pending.text);
    if (!sent.ok) {
      await replacePendingWithUnsent(deps, groupId, entryId, { text: pending.text, acceptedAt: pending.acceptedAt, reason: "send_failed" });
    }
    pushInboxChanged(deps, { projectId: projectOfAsk(ask), groupId });
  });
}
