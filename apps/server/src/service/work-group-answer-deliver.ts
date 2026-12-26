import type { ContractOutputs, WorkGroupInboxEntry } from "@orca-board/contract";
import { extractHerdrRpcErrorKind } from "../adapters/herdr-actions.ts";
import type { ServicePartDeps } from "./service-parts.ts";
import type { WorkGroupResult, WorkGroupServiceError } from "./work-group-access.ts";
import {
  clearPending, movePendingToSupersededUnsent, recordAnswer, replacePendingWithUnsent,
  type InboxAnswer, type InboxPending,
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

export type FoundRecipient = Extract<AnswerRecipient, { readonly status: "found" }> & {
  readonly explicitToLiaison: boolean;
};
export interface OpenAsk extends AskInInbox {
  readonly now: TerminalsNow;
  readonly by: InboxAnswer["by"];
  readonly recipient: FoundRecipient | null;
}
type AnswerOutput = ContractOutputs["workGroups"]["answer"];

export const unavailableError = (message: string, reason?: string): WorkGroupServiceError =>
  reason === undefined
    ? { ok: false, code: "BACKEND_UNAVAILABLE", message }
    : { ok: false, code: "BACKEND_UNAVAILABLE", message, reason };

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
        explicitToLiaison: true,
      },
    };
  }
  const found = findRecipient(now, ask);
  return found.status === "found"
    ? { status: "found", recipient: { ...found, explicitToLiaison: false } }
    : found;
}

function describeQuestion({ inbox, entry }: AskInInbox, answer: string): string {
  return [`[orca:answer] [${inbox.groupId}] ${entry.id}`, `Question: ${entry.ask?.question ?? entry.summary}`, `Answer: ${answer}`].join("\n");
}

function composeAnswer(ask: OpenAsk, recipient: FoundRecipient, text: string): string {
  const message = describeQuestion(ask, text);
  if (!recipient.explicitToLiaison && !recipient.askerClosed) return message;
  const asker = resolveTerminalRef(ask.entry.from, ask.now.machineCtx).terminalId;
  return recipient.explicitToLiaison
    ? `${message}\nForwarded to you as liaison; the original question was from ${asker}.`
    : `${message}\nThe AI that asked this (${asker}) has closed, so the answer comes to you instead. Please take it from here.`;
}

export function composeCheckMessage(ask: AskInInbox): string {
  const { inbox, entry } = ask;
  return [
    `[orca:check] [${inbox.groupId}] ${entry.id}`,
    `Question: ${entry.ask?.question ?? entry.summary}`,
    "Please check if this was already answered in your terminal.",
    `If answered: orca work-group answer ${entry.id} "<what was answered>" --received`,
    `If not found: orca work-group answer ${entry.id} "<where you checked>" --not-found`,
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

type SendRecordDetailedResult =
  | { readonly ok: true; readonly output: AnswerOutput }
  | { readonly ok: false; readonly stage: "send_failed"; readonly error: WorkGroupServiceError }
  | { readonly ok: false; readonly stage: "record_failed"; readonly error: WorkGroupServiceError; readonly answer: InboxAnswer };

async function sendThenRecordDetailed(deps: AnswerDeliveryDeps, ask: OpenAsk, text: string): Promise<SendRecordDetailedResult> {
  const { inbox: { groupId }, entry, recipient } = ask;
  if (recipient !== null) {
    try {
      await deps.herdrDispatch.sendToTerminal({ terminal: recipient.address, text: composeAnswer(ask, recipient, text) });
    } catch (err: unknown) {
      deps.logger.warn("work_group_answer_send_failed", { groupId, entryId: entry.id, terminal: recipient.address, ...describeAnswerError(err) });
      return {
        ok: false,
        stage: "send_failed",
        error: unavailableError(`The answer could not be delivered to ${recipient.terminalId}. The entry still counts as unanswered.`, "send_failed"),
      };
    }
  }
  const copiedToLiaison = (await copyToLiaison(deps, ask, text)).ok;
  const notRecorded = unavailableError(
    recipient === null
      ? "The answer could not be recorded. The entry still counts as unanswered."
      : `The answer reached ${recipient.terminalId} but could not be recorded, so the entry still counts as unanswered. Answering again sends it a second time.`,
    "send_failed",
  );
  const answer: InboxAnswer = {
    at: deps.now().toISOString(), by: ask.by, text,
    via: recipient === null ? "received" : "sent",
    deliveredTo: recipient?.terminalId ?? null,
    viaLiaison: recipient?.viaLiaison ?? false,
    copiedToLiaison,
  };
  try {
    const answered = await recordAnswer(deps, groupId, entry.id, answer);
    return answered === null
      ? { ok: false, stage: "record_failed", error: notRecorded, answer }
      : { ok: true, output: { status: "answered", entry: answered } };
  } catch (err: unknown) {
    deps.logger.warn("work_group_answer_record_failed", { groupId, entryId: entry.id, ...describeAnswerError(err) });
    return { ok: false, stage: "record_failed", error: notRecorded, answer };
  }
}

/** First sent, then recorded: dying in between means the answer is given twice, never that it is lost. */
export async function sendThenRecord(deps: AnswerDeliveryDeps, ask: OpenAsk, text: string): Promise<WorkGroupResult<AnswerOutput>> {
  const result = await sendThenRecordDetailed(deps, ask, text);
  return result.ok ? result : result.error;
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

type WriteStepResult = { readonly ok: true } | { readonly ok: false; readonly reason: "write_failed" };

async function runWriteOrRetry(
  deps: AnswerDeliveryDeps,
  groupId: InboxGroupId,
  entryId: string,
  step: string,
  scheduleRetry: () => void,
  op: () => Promise<unknown>,
): Promise<WriteStepResult> {
  try {
    await op();
    return { ok: true };
  } catch (err: unknown) {
    deps.logger.warn(`work_group_answer_due_${step}_failed`, { groupId, entryId, ...describeAnswerError(err) });
    scheduleRetry();
    return { ok: false, reason: "write_failed" };
  }
}

export function unsavedAnswerKey(groupId: InboxGroupId, entryId: string, acceptedAt: string): string {
  return `${groupId}\0${entryId}\0${acceptedAt}`;
}

export type AnswerEntryState =
  | { readonly state: "answered"; readonly pending: InboxPending | undefined; readonly savedKey: string | null }
  | { readonly state: "sent_unsaved"; readonly pending: InboxPending; readonly savedKey: string; readonly answer: InboxAnswer }
  | { readonly state: "pending_waiting"; readonly pending: InboxPending }
  | { readonly state: "pending_due"; readonly pending: InboxPending; readonly savedKey: string }
  | { readonly state: "none" };

/** Single state check for an entry's answer lifecycle shared by delivery, undo, immediate answer, and recovery. */
export function inspectAnswerState(params: {
  readonly groupId: InboxGroupId;
  readonly entry: WorkGroupInboxEntry;
  readonly unsavedAnswers: ReadonlyMap<string, InboxAnswer>;
  readonly nowMs: number;
}): AnswerEntryState {
  const { groupId, entry, unsavedAnswers, nowMs } = params;
  const pending = entry.pending;
  const savedKey = pending === undefined ? null : unsavedAnswerKey(groupId, entry.id, pending.acceptedAt);
  if (entry.answer !== undefined) return { state: "answered", pending, savedKey };
  if (pending === undefined || savedKey === null) return { state: "none" };
  const savedAnswer = unsavedAnswers.get(savedKey);
  if (savedAnswer !== undefined) return { state: "sent_unsaved", pending, savedKey, answer: savedAnswer };
  const sendAtMs = Date.parse(pending.sendAt);
  if (Number.isFinite(sendAtMs) && sendAtMs > nowMs) return { state: "pending_waiting", pending };
  return { state: "pending_due", pending, savedKey };
}

export async function tryRecordUnsavedAnswer(
  deps: AnswerDeliveryDeps,
  ask: AskInInbox,
  state: Extract<AnswerEntryState, { readonly state: "sent_unsaved" }>,
  unsavedAnswers: Map<string, InboxAnswer>,
  cancelTimer: () => void,
): Promise<WorkGroupResult<{ readonly status: "already_answered"; readonly entry: WorkGroupInboxEntry }>> {
  const { inbox: { groupId }, entry } = ask;
  try {
    const recorded = await recordAnswer(deps, groupId, entry.id, state.answer);
    if (recorded === null) throw new Error("entry_missing_for_record");
    unsavedAnswers.delete(state.savedKey);
    cancelTimer();
    pushInboxChanged(deps, { projectId: projectOfAsk(ask), groupId });
    return { ok: true, output: { status: "already_answered", entry: recorded } };
  } catch (err: unknown) {
    deps.logger.warn("work_group_answer_record_retry_failed", { groupId, entryId: entry.id, ...describeAnswerError(err) });
    return unavailableError("The answer was already delivered but could not be recorded yet. The entry still counts as unanswered.", "send_failed");
  }
}

export interface DueDeliveryOptions {
  readonly reschedule: (sendAtIso: string) => void;
  readonly scheduleRetry: () => void;
  readonly isClosed: () => boolean;
  readonly unsavedAnswers: Map<string, InboxAnswer>;
}

async function deliverDuePendingEntry(
  deps: AnswerDeliveryDeps,
  ask: AskInInbox,
  now: TerminalsNow,
  pending: InboxPending,
  savedKey: string,
  options: DueDeliveryOptions,
): Promise<void> {
  const { inbox: { groupId }, entry } = ask;
  const { scheduleRetry, isClosed, unsavedAnswers } = options;
  const writeAndNotify = async (step: string, op: () => Promise<unknown>): Promise<void> => {
    if ((await runWriteOrRetry(deps, groupId, entry.id, step, scheduleRetry, op)).ok) {
      pushInboxChanged(deps, { projectId: projectOfAsk(ask), groupId });
    }
  };
  if (entry.supersededBy !== undefined || (entry.ask?.version ?? 1) !== pending.version) {
    await writeAndNotify("superseded", () =>
      movePendingToSupersededUnsent(deps, groupId, entry.id, { text: pending.text, acceptedAt: pending.acceptedAt, reason: "question_changed" }),
    );
    return;
  }
  const target = resolveAnswerTarget(now, ask, pending.toLiaison);
  if (target.status !== "found") {
    const reason = target.status === "machine_offline"
      ? "send_failed"
      : pending.toLiaison
        ? "no_liaison"
        : "nobody_left";
    await writeAndNotify("unsent", () =>
      replacePendingWithUnsent(deps, groupId, entry.id, { text: pending.text, acceptedAt: pending.acceptedAt, reason }),
    );
    return;
  }
  if (isClosed()) return;
  const sent = await sendThenRecordDetailed(deps, { ...ask, now, by: pending.by, recipient: target.recipient }, pending.text);
  if (sent.ok) { pushInboxChanged(deps, { projectId: projectOfAsk(ask), groupId }); return; }
  if (sent.stage === "record_failed") { unsavedAnswers.set(savedKey, sent.answer); scheduleRetry(); return; }
  await writeAndNotify("send_failed", () =>
    replacePendingWithUnsent(deps, groupId, entry.id, { text: pending.text, acceptedAt: pending.acceptedAt, reason: "send_failed" }),
  );
}

/** Delivers a due `pending` entry after re-reading terminals and inbox inside the ask lane. */
export async function deliverDuePending(
  deps: AnswerDeliveryDeps,
  groupId: InboxGroupId,
  entryId: string,
  options: DueDeliveryOptions,
): Promise<void> {
  const { reschedule, scheduleRetry, isClosed, unsavedAnswers } = options;
  await runInAskLane(deps.herdrClient, groupId, entryId, async () => {
    if (isClosed()) return;
    const loaded = await readDueState(deps, groupId, entryId);
    if (isClosed()) return;
    if (!loaded.ok || loaded.read.status === "unreadable") { scheduleRetry(); return; }
    if (loaded.read.status === "no_group") return;
    const entry = loaded.read.inbox.entries.find((item) => item.id === entryId);
    if (entry === undefined) return;
    const ask: AskInInbox = { inbox: loaded.read.inbox, entry };
    const state = inspectAnswerState({ groupId, entry, unsavedAnswers, nowMs: deps.now().getTime() });
    if (state.state === "none") return;
    if (state.state === "answered") {
      if (state.savedKey !== null) unsavedAnswers.delete(state.savedKey);
      if (state.pending !== undefined) await runWriteOrRetry(deps, groupId, entry.id, "clear", scheduleRetry, () => clearPending(deps, groupId, entry.id));
      return;
    }
    if (state.state === "sent_unsaved") {
      const recorded = await tryRecordUnsavedAnswer(deps, ask, state, unsavedAnswers, () => undefined);
      if (!recorded.ok) scheduleRetry();
      return;
    }
    if (state.state === "pending_waiting") { reschedule(state.pending.sendAt); return; }
    await deliverDuePendingEntry(deps, ask, loaded.now, state.pending, state.savedKey, options);
  });
}
