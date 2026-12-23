import {
  DispatchInboxDocSchema,
  WORK_GROUP_DISPATCH_INBOX_DOC_GROUP_ID,
  WORK_GROUP_DISPATCH_INBOX_DOC_NAME,
  WorkGroupInboxDocSchema,
  workGroupInboxDocName,
  type ContractInputs,
  type ContractOutputs,
  type Identity,
  type WorkGroupInboxEntry,
} from "@orca-board/contract";
import { extractHerdrRpcErrorKind } from "../adapters/herdr-actions.ts";
import type { ServicePartDeps } from "./service-parts.ts";
import { extractCallerDocGroupId, forbiddenError, type WorkGroupResult, type WorkGroupServiceError } from "./work-group-access.ts";
import {
  findLiaison, findRecipient, identifyAnswerer, projectOfAsk,
  type AnswerCaller, type AnswerRecipient, type AskInInbox, type TerminalsNow,
} from "./work-group-answer-target.ts";
import { runInAskLane } from "./work-group-ask-lane.ts";
import { readAllInboxes, readInbox, type InboxGroupId, type InboxView } from "./work-group-asks-read.ts";
import { casUpdateDoc } from "./work-group-doc-cas.ts";
import { pushInboxChanged } from "./work-group-inbox-changes.ts";
import { buildMachineLookupFromViews, resolveTerminalRef } from "./work-group-terminal-address.ts";

const PROCEDURE = "workGroups.answer";

export type AnswerServiceDeps = Pick<ServicePartDeps, "herdrClient" | "herdrDispatch" | "boardService" | "store" | "eventBus" | "logger" | "now">;
type AnswerInput = ContractInputs["workGroups"]["answer"];
type AnswerOutput = ContractOutputs["workGroups"]["answer"];
type InboxAnswer = NonNullable<WorkGroupInboxEntry["answer"]>;
type FoundRecipient = Extract<AnswerRecipient, { readonly status: "found" }>;

/** An answer that was let in and not sent yet. `deliverAnswer` checks everything again, because time may have passed. */
export interface AcceptedAnswer {
  readonly caller: AnswerCaller;
  readonly input: AnswerInput;
  readonly groupId: InboxGroupId;
}

export interface WorkGroupAnswerService {
  /** Decides whether this answer may be given and could be delivered. Sends and writes nothing. */
  acceptAnswer(identity: Identity, input: AnswerInput, boundAgentId?: string | null): Promise<WorkGroupResult<AcceptedAnswer>>;
  /** Sends it, then records it. A delay for taking an answer back would go before this call. */
  deliverAnswer(accepted: AcceptedAnswer): Promise<WorkGroupResult<AnswerOutput>>;
  answer(identity: Identity, input: AnswerInput, boundAgentId?: string | null): Promise<WorkGroupResult<AnswerOutput>>;
}

interface OpenAsk extends AskInInbox {
  readonly now: TerminalsNow;
  readonly by: InboxAnswer["by"];
  /** `null` when the answer is only recorded. */
  readonly recipient: FoundRecipient | null;
}

type Judged =
  | { readonly status: "open"; readonly ask: OpenAsk }
  | { readonly status: "settled"; readonly output: AnswerOutput };

function unavailable(message: string): WorkGroupServiceError {
  return { ok: false, code: "BACKEND_UNAVAILABLE", message };
}

function invalid(field: string, message: string): WorkGroupServiceError {
  return { ok: false, code: "INVALID_INPUT", field, message };
}

/** Error messages may quote what was being sent or written, so only the kind of error goes into the log. */
function describeError(err: unknown): { readonly errorName: string; readonly errorKind: string | null } {
  return { errorName: err instanceof Error ? err.name : typeof err, errorKind: extractHerdrRpcErrorKind(err) ?? null };
}

async function readTerminalsNow(deps: AnswerServiceDeps): Promise<TerminalsNow> {
  const listed = await deps.herdrClient.listTerminals(true);
  const machineCtx = buildMachineLookupFromViews({
    boardService: deps.boardService, store: deps.store, machines: listed.machines, nowIso: deps.now().toISOString(),
  });
  return { terminals: listed.terminals, machineCtx };
}

function pickEntry(inbox: InboxView, entryId: string): AskInInbox[] {
  const entry = inbox.entries.find((item) => item.id === entryId);
  return entry === undefined ? [] : [{ inbox, entry }];
}

const notFound = (entryId: string): WorkGroupServiceError => invalid("entryId", `No inbox entry "${entryId}".`);

async function findInGroup(deps: AnswerServiceDeps, groupId: InboxGroupId, entryId: string): Promise<WorkGroupResult<AskInInbox>> {
  const read = await readInbox(deps, groupId);
  if (read.status === "no_group") return invalid("groupId", `Work group "${groupId}" does not exist.`);
  if (read.status === "unreadable") return unavailable(`The ${read.missing.doc} of ${groupId} could not be read.`);
  const [ask] = pickEntry(read.inbox, entryId);
  return ask === undefined ? notFound(entryId) : { ok: true, output: ask };
}

async function findAnywhere(deps: AnswerServiceDeps, now: TerminalsNow, caller: AnswerCaller, entryId: string): Promise<WorkGroupResult<AskInInbox>> {
  const { inboxes, unreadable } = await readAllInboxes(deps);
  const all = inboxes.flatMap((inbox) => pickEntry(inbox, entryId));
  // `received` lets the most callers through; the exact check comes once the entry is known.
  const [ask, ...others] = all.filter((item) => identifyAnswerer(now, caller, item, true) !== null);
  if (ask === undefined) {
    if (all.length > 0) return forbiddenError(caller.identity, PROCEDURE);
    return unreadable.length > 0 ? unavailable("Some inboxes could not be read, so the entry may still exist. Name its group with groupId.") : notFound(entryId);
  }
  if (others.length === 0) return { ok: true, output: ask };
  return invalid("groupId", `Entry "${entryId}" is in several inboxes; name one with groupId: ${[ask, ...others].map(({ inbox }) => inbox.groupId).join(", ")}.`);
}

/** A group role is held to its own group, whether it names one or not. */
function findAsk(deps: AnswerServiceDeps, now: TerminalsNow, caller: AnswerCaller, input: AnswerInput): Promise<WorkGroupResult<AskInInbox>> {
  const ownGroupId = extractCallerDocGroupId(caller.identity);
  const groupId = input.groupId ?? ownGroupId ?? undefined;
  if (ownGroupId !== null && groupId !== ownGroupId) return Promise.resolve(forbiddenError(caller.identity, PROCEDURE));
  return groupId === undefined ? findAnywhere(deps, now, caller, input.entryId) : findInGroup(deps, groupId, input.entryId);
}

function latestVersion({ inbox, entry }: AskInInbox): WorkGroupInboxEntry {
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

function settledOutput(ask: AskInInbox, version: number | undefined): AnswerOutput | null {
  if (ask.entry.supersededBy !== undefined) return { status: "superseded", entry: latestVersion(ask) };
  if (ask.entry.answer !== undefined) return { status: "already_answered", entry: ask.entry };
  return version !== undefined && version !== (ask.entry.ask?.version ?? 1) ? { status: "superseded", entry: ask.entry } : null;
}

/** Everything that decides whether an answer may be given, from the documents and terminals as they are now. */
async function judge(deps: AnswerServiceDeps, caller: AnswerCaller, input: AnswerInput): Promise<WorkGroupResult<Judged & { readonly groupId: InboxGroupId }>> {
  const now = await readTerminalsNow(deps);
  const found = await findAsk(deps, now, caller, input);
  if (!found.ok) return found;
  const ask = found.output;
  const { groupId } = ask.inbox;
  const received = input.received === true;
  const by = identifyAnswerer(now, caller, ask, received);
  if (by === null) return forbiddenError(caller.identity, PROCEDURE);
  if (ask.entry.kind !== "decide") {
    return invalid("entryId", `Entry "${input.entryId}" is a ${ask.entry.kind} report and does not wait for an answer; send a normal message instead (当普通的话发).`);
  }
  const output = settledOutput(ask, input.version);
  if (output !== null) return { ok: true, output: { status: "settled", output, groupId } };
  if (received) return { ok: true, output: { status: "open", ask: { ...ask, now, by, recipient: null }, groupId } };
  const recipient = findRecipient(now, ask);
  if (recipient.status === "machine_offline") return unavailable("The machine of the AI that asked cannot be reached. The entry still counts as unanswered.");
  if (recipient.status === "nobody") return unavailable("The AI that asked has closed and no lead or liaison is left to pass the answer on. The entry still counts as unanswered.");
  return { ok: true, output: { status: "open", ask: { ...ask, now, by, recipient }, groupId } };
}

function describeQuestion({ inbox, entry }: AskInInbox, answer: string): string {
  return [`[orca:answer] [${inbox.groupId}] ${entry.id}`, `Question: ${entry.ask?.question ?? entry.summary}`, `Answer: ${answer}`].join("\n");
}

function composeAnswer(ask: OpenAsk, recipient: FoundRecipient, text: string): string {
  const message = describeQuestion(ask, text);
  if (!recipient.askerClosed) return message;
  const asker = resolveTerminalRef(ask.entry.from, ask.now.machineCtx).terminalId;
  return `${message}\nThe AI that asked this (${asker}) has closed (原来问的已经关了), so the answer comes to you instead. Please take it from here.`;
}

/** Marks the entry. Retries only repeat the write; `null` when the entry is gone. */
function recordAnswer(deps: AnswerServiceDeps, groupId: InboxGroupId, entryId: string, answer: InboxAnswer): Promise<WorkGroupInboxEntry | null> {
  const { herdrClient, herdrDispatch } = deps;
  const mark = <Doc extends { readonly entries: readonly WorkGroupInboxEntry[] }>(current: Doc | null, withEntries: (doc: Doc, entries: WorkGroupInboxEntry[]) => Doc) => {
    const entry = current?.entries.find((item) => item.id === entryId);
    if (current === null || entry === undefined) return { nextDoc: current, shouldWrite: false, result: null };
    const answered: WorkGroupInboxEntry = { ...entry, answer };
    return { nextDoc: withEntries(current, current.entries.map((item) => (item === entry ? answered : item))), shouldWrite: true, result: answered };
  };
  if (groupId === WORK_GROUP_DISPATCH_INBOX_DOC_GROUP_ID) {
    return casUpdateDoc({
      herdrClient, herdrDispatch, docName: WORK_GROUP_DISPATCH_INBOX_DOC_NAME, parseDoc: (raw) => DispatchInboxDocSchema.parse(raw),
      mutate: (current) => mark(current, (doc, entries) => ({ ...doc, entries })),
    });
  }
  return casUpdateDoc({
    herdrClient, herdrDispatch, docName: workGroupInboxDocName(groupId), parseDoc: (raw) => WorkGroupInboxDocSchema.parse(raw),
    mutate: (current) => mark(current, (doc, entries) => ({ ...doc, entries })),
  });
}

/** The owner's answers are copied to the liaison, who would otherwise not know. Failing to do so changes nothing else. */
async function copyToLiaison(deps: AnswerServiceDeps, ask: OpenAsk, text: string): Promise<void> {
  if (ask.by.kind !== "owner" || ask.recipient === null) return;
  const liaison = findLiaison(ask.now, projectOfAsk(ask));
  if (liaison === null || liaison.address === ask.recipient.address) return;
  try {
    await deps.herdrDispatch.sendToTerminal({
      terminal: liaison.address,
      text: `${describeQuestion(ask, text)}\nFor your information: the owner answered this and ${ask.recipient.terminalId} has received it.`,
    });
  } catch (err: unknown) {
    deps.logger.warn("work_group_answer_copy_failed", { groupId: ask.inbox.groupId, terminal: liaison.address, ...describeError(err) });
  }
}

/** First sent, then recorded: dying in between means the answer is given twice, never that it is lost. */
async function sendThenRecord(deps: AnswerServiceDeps, ask: OpenAsk, input: AnswerInput): Promise<WorkGroupResult<AnswerOutput>> {
  const { inbox: { groupId }, entry, recipient } = ask;
  if (recipient !== null) {
    try {
      await deps.herdrDispatch.sendToTerminal({ terminal: recipient.address, text: composeAnswer(ask, recipient, input.text) });
    } catch (err: unknown) {
      deps.logger.warn("work_group_answer_send_failed", { groupId, entryId: entry.id, terminal: recipient.address, ...describeError(err) });
      return unavailable(`The answer could not be delivered to ${recipient.terminalId}. The entry still counts as unanswered.`);
    }
  }
  const notRecorded = unavailable(recipient === null
    ? "The answer could not be recorded. The entry still counts as unanswered."
    : `The answer reached ${recipient.terminalId} but could not be recorded, so the entry still counts as unanswered. Answering again sends it a second time.`);
  try {
    const answered = await recordAnswer(deps, groupId, entry.id, {
      at: deps.now().toISOString(), by: ask.by, text: input.text,
      ...(recipient === null ? { via: "received", deliveredTo: null } : { via: "sent", deliveredTo: recipient.terminalId }),
    });
    return answered === null ? notRecorded : { ok: true, output: { status: "answered", entry: answered } };
  } catch (err: unknown) {
    deps.logger.warn("work_group_answer_record_failed", { groupId, entryId: entry.id, ...describeError(err) });
    return notRecorded;
  }
}

async function deliver(deps: AnswerServiceDeps, { caller, input, groupId }: AcceptedAnswer): Promise<WorkGroupResult<AnswerOutput>> {
  const done = await runInAskLane(deps.herdrClient, groupId, input.entryId, async () => {
    const judged = await judge(deps, caller, { ...input, groupId });
    if (!judged.ok) return { result: judged, ask: null };
    if (judged.output.status === "settled") return { result: { ok: true, output: judged.output.output } as const, ask: null };
    return { result: await sendThenRecord(deps, judged.output.ask, input), ask: judged.output.ask };
  });
  if (done.ask !== null && done.result.ok) {
    pushInboxChanged(deps, { projectId: projectOfAsk(done.ask), groupId });
    await copyToLiaison(deps, done.ask, input.text);
  }
  return done.result;
}

export function createWorkGroupAnswerService(deps: AnswerServiceDeps): WorkGroupAnswerService {
  const guard = async <T>(step: () => Promise<WorkGroupResult<T>>): Promise<WorkGroupResult<T>> => {
    try {
      return await step();
    } catch (err: unknown) {
      deps.logger.warn("work_group_answer_failed", describeError(err));
      return unavailable("The work group documents or terminals could not be read. Nothing was sent or recorded.");
    }
  };
  const acceptAnswer: WorkGroupAnswerService["acceptAnswer"] = (identity, input, boundAgentId = null) => guard(async () => {
    const caller: AnswerCaller = { identity, agentId: boundAgentId };
    const judged = await judge(deps, caller, input);
    return judged.ok ? { ok: true, output: { caller, input, groupId: judged.output.groupId } } : judged;
  });
  const deliverAnswer: WorkGroupAnswerService["deliverAnswer"] = (accepted) => guard(() => deliver(deps, accepted));
  return {
    acceptAnswer,
    deliverAnswer,
    async answer(identity, input, boundAgentId) {
      const accepted = await acceptAnswer(identity, input, boundAgentId);
      return accepted.ok ? deliverAnswer(accepted.output) : accepted;
    },
  };
}
