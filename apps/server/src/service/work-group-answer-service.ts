import {
  DEFAULT_ORCHESTRATION_LIMITS,
  WORK_GROUP_DISPATCH_INBOX_DOC_GROUP_ID,
  type ContractInputs,
  type ContractOutputs,
  type Identity,
  type WorkGroupInboxEntry,
} from "@orca-board/contract";
import { extractCallerDocGroupId, forbiddenError, type WorkGroupResult, type WorkGroupServiceError } from "./work-group-access.ts";
import {
  composeCheckMessage, deliverDuePending, describeAnswerError, inspectAnswerState, latestAskVersion,
  readTerminalsNow, resolveAnswerTarget, sendThenRecord, tryRecordUnsavedAnswer, unavailableError,
  unsavedAnswerKey, type AnswerDeliveryDeps, type OpenAsk,
} from "./work-group-answer-deliver.ts";
import {
  clearPending, stripOwnerOnlyInboxFields, writeCheck, writeNotFound, writePending,
  type InboxAnswer, type InboxPending,
} from "./work-group-answer-store.ts";
import { identifyAnswerer, projectOfAsk, type AnswerCaller, type AskInInbox, type TerminalsNow } from "./work-group-answer-target.ts";
import { createPendingTimerScheduler } from "./work-group-answer-undo.ts";
import { runInAskLane } from "./work-group-ask-lane.ts";
import { describeAsk, isReportedByLead } from "./work-group-asks.ts";
import { readAllInboxes, readInbox, type InboxGroupId, type InboxView } from "./work-group-asks-read.ts";
import { pushInboxChanged } from "./work-group-inbox-changes.ts";

const PROCEDURE = "workGroups.answer";
const UNDO_PROCEDURE = "workGroups.undoAnswer";
const CHECK_PROCEDURE = "workGroups.checkAnswer";
const LIST_ASKS_PROCEDURE = "workGroups.listAsks";

type UndoConfigSource = () =>
  | { readonly limits: { readonly answerUndoSeconds: number } }
  | Promise<{ readonly limits: { readonly answerUndoSeconds: number } }>;

export type AnswerServiceDeps = AnswerDeliveryDeps & { readonly getOrchestration?: UndoConfigSource };

type AnswerInput = ContractInputs["workGroups"]["answer"];
type AnswerOutput = ContractOutputs["workGroups"]["answer"];
type UndoAnswerInput = ContractInputs["workGroups"]["undoAnswer"];
type UndoAnswerOutput = ContractOutputs["workGroups"]["undoAnswer"];
type CheckAnswerInput = ContractInputs["workGroups"]["checkAnswer"];
type CheckAnswerOutput = ContractOutputs["workGroups"]["checkAnswer"];
type ListAsksOutput = ContractOutputs["workGroups"]["listAsks"];

interface AcceptedAnswer {
  readonly caller: AnswerCaller;
  readonly input: AnswerInput;
  readonly groupId: InboxGroupId;
}

export interface WorkGroupAnswerService {
  acceptAnswer(identity: Identity, input: AnswerInput, boundAgentId?: string | null): Promise<WorkGroupResult<AcceptedAnswer>>;
  deliverAnswer(accepted: AcceptedAnswer): Promise<WorkGroupResult<AnswerOutput>>;
  answer(identity: Identity, input: AnswerInput, boundAgentId?: string | null): Promise<WorkGroupResult<AnswerOutput>>;
  undoAnswer(identity: Identity, input: UndoAnswerInput): Promise<WorkGroupResult<UndoAnswerOutput>>;
  checkAnswer(identity: Identity, input: CheckAnswerInput): Promise<WorkGroupResult<CheckAnswerOutput>>;
  listAsks(identity: Identity): Promise<WorkGroupResult<ListAsksOutput>>;
  start(): Promise<void>;
  close(): void;
}

const invalid = (field: string, message: string): WorkGroupServiceError => ({ ok: false, code: "INVALID_INPUT", field, message });
const notFoundErr = (entryId: string): WorkGroupServiceError => invalid("entryId", `No inbox entry "${entryId}".`);

const forCaller = <T extends { readonly entry: WorkGroupInboxEntry }>(identity: Identity, output: T): T =>
  identity.kind === "owner" ? output : { ...output, entry: stripOwnerOnlyInboxFields(output.entry) };

function pickEntry(inbox: InboxView, entryId: string): AskInInbox[] {
  const entry = inbox.entries.find((item) => item.id === entryId);
  return entry === undefined ? [] : [{ inbox, entry }];
}

async function findInGroup(deps: AnswerServiceDeps, groupId: InboxGroupId, entryId: string): Promise<WorkGroupResult<AskInInbox>> {
  const read = await readInbox(deps, groupId);
  if (read.status === "no_group") return invalid("groupId", `Work group "${groupId}" does not exist.`);
  if (read.status === "unreadable") return unavailableError(`The ${read.missing.doc} of ${groupId} could not be read.`, "read_failed");
  const [ask] = pickEntry(read.inbox, entryId);
  return ask === undefined ? notFoundErr(entryId) : { ok: true, output: ask };
}

async function findAnywhere(deps: AnswerServiceDeps, now: TerminalsNow, caller: AnswerCaller, entryId: string): Promise<WorkGroupResult<AskInInbox>> {
  const { inboxes, unreadable } = await readAllInboxes(deps);
  const all = inboxes.flatMap((inbox) => pickEntry(inbox, entryId));
  const [ask, ...others] = all.filter((item) => identifyAnswerer(now, caller, item, true) !== null);
  if (ask === undefined) {
    if (all.length > 0) return forbiddenError(caller.identity, PROCEDURE);
    return unreadable.length > 0 ? unavailableError("Some inboxes could not be read, so the entry may still exist. Name its group with groupId.", "read_failed") : notFoundErr(entryId);
  }
  if (others.length === 0) return { ok: true, output: ask };
  return invalid("groupId", `Entry "${entryId}" is in several inboxes; name one with groupId: ${[ask, ...others].map(({ inbox }) => inbox.groupId).join(", ")}.`);
}

function findAsk(deps: AnswerServiceDeps, now: TerminalsNow, caller: AnswerCaller, input: AnswerInput): Promise<WorkGroupResult<AskInInbox>> {
  const ownGroupId = extractCallerDocGroupId(caller.identity);
  const groupId = input.groupId ?? ownGroupId ?? undefined;
  if (ownGroupId !== null && groupId !== ownGroupId) return Promise.resolve(forbiddenError(caller.identity, PROCEDURE));
  return groupId === undefined ? findAnywhere(deps, now, caller, input.entryId) : findInGroup(deps, groupId, input.entryId);
}

function settledOutput(ask: AskInInbox, version: number | undefined): AnswerOutput | null {
  if (ask.entry.supersededBy !== undefined) return { status: "superseded", entry: latestAskVersion(ask) };
  if (ask.entry.answer !== undefined) return { status: "already_answered", entry: ask.entry };
  return version !== undefined && version !== (ask.entry.ask?.version ?? 1) ? { status: "superseded", entry: ask.entry } : null;
}

function checkAnswerFlags(identity: Identity, input: AnswerInput): WorkGroupServiceError | null {
  const undoable = input.undoable === true;
  const received = input.received === true;
  const notFound = input.notFound === true;
  const toLiaison = input.toLiaison === true;
  if (undoable && received) return invalid("undoable", "undoable and received cannot be used together.");
  if (undoable && notFound) return invalid("undoable", "undoable and notFound cannot be used together.");
  if (notFound && received) return invalid("notFound", "notFound and received cannot be used together.");
  if (notFound && toLiaison) return invalid("notFound", "notFound and toLiaison cannot be used together.");
  if (toLiaison && received) return invalid("toLiaison", "toLiaison and received cannot be used together.");
  if (identity.kind !== "owner" && (undoable || toLiaison)) return forbiddenError(identity, PROCEDURE);
  return null;
}

type Judged = { readonly status: "open"; readonly ask: OpenAsk } | { readonly status: "settled"; readonly output: AnswerOutput };

function targetUnavailableError(status: "machine_offline" | "nobody", toLiaison: boolean): WorkGroupServiceError {
  if (status === "machine_offline") return unavailableError("The machine of the AI that asked cannot be reached. The entry still counts as unanswered.", "machine_offline");
  return toLiaison
    ? unavailableError("No live liaison is available for this project.", "no_liaison")
    : unavailableError("The AI that asked has closed and no lead or liaison is left to pass the answer on. The entry still counts as unanswered.", "nobody_left");
}

async function judge(deps: AnswerServiceDeps, caller: AnswerCaller, input: AnswerInput): Promise<WorkGroupResult<Judged & { readonly groupId: InboxGroupId }>> {
  const flagError = checkAnswerFlags(caller.identity, input);
  if (flagError !== null) return flagError;
  const received = input.received === true;
  const notFound = input.notFound === true;
  const toLiaison = input.toLiaison === true;
  const now = await readTerminalsNow(deps);
  const found = await findAsk(deps, now, caller, input);
  if (!found.ok) return found;
  const ask = found.output;
  const by = identifyAnswerer(now, caller, ask, received || notFound);
  if (by === null) return forbiddenError(caller.identity, PROCEDURE);
  if (ask.entry.kind !== "decide") return invalid("entryId", `Entry "${input.entryId}" is a ${ask.entry.kind} report and does not wait for an answer; send a normal message instead.`);
  const settled = settledOutput(ask, input.version);
  if (settled !== null) return { ok: true, output: { status: "settled", output: settled, groupId: ask.inbox.groupId } };
  if (notFound && ask.entry.check === undefined) return invalid("notFound", "No check was requested for this entry.");
  if (input.undoable === true && ask.entry.pending !== undefined) {
    return { ok: true, output: { status: "open", ask: { ...ask, now, by, recipient: null }, groupId: ask.inbox.groupId } };
  }
  if (received || notFound) return { ok: true, output: { status: "open", ask: { ...ask, now, by, recipient: null }, groupId: ask.inbox.groupId } };
  const target = resolveAnswerTarget(now, ask, toLiaison);
  if (target.status !== "found") return targetUnavailableError(target.status, toLiaison);
  return { ok: true, output: { status: "open", ask: { ...ask, now, by, recipient: target.recipient }, groupId: ask.inbox.groupId } };
}

export function createWorkGroupAnswerService(deps: AnswerServiceDeps): WorkGroupAnswerService {
  const unsavedAnswers = new Map<string, InboxAnswer>();
  const guard = async <T>(step: () => Promise<WorkGroupResult<T>>): Promise<WorkGroupResult<T>> => {
    try {
      return await step();
    } catch (err: unknown) {
      deps.logger.warn("work_group_answer_failed", describeAnswerError(err));
      return unavailableError("The work group documents or terminals could not be read. Nothing was sent or recorded.", "read_failed");
    }
  };
  const recover = async (): Promise<void> => {
    if (scheduler.isClosed()) return;
    const sinceSeq = scheduler.beginRecovery();
    try {
      const { inboxes, unreadable } = await readAllInboxes(deps);
      if (scheduler.isClosed()) return;
      const nowMs = deps.now().getTime();
      const pendingTargets = inboxes.flatMap((inbox) =>
        inbox.entries.flatMap((entry) => {
          const state = inspectAnswerState({ groupId: inbox.groupId, entry, unsavedAnswers, nowMs });
          if (state.state === "none" || state.pending === undefined) return [];
          return [{ groupId: inbox.groupId, entryId: entry.id, sendAt: state.pending.sendAt }];
        }),
      );
      for (const target of pendingTargets) {
        scheduler.scheduleFromRecovery(target.groupId, target.entryId, target.sendAt, sinceSeq);
      }
      if (unreadable.length > 0) scheduler.scheduleRecoveryRetry();
    } catch (err: unknown) {
      deps.logger.warn("work_group_answer_recover_failed", describeAnswerError(err));
      if (!scheduler.isClosed()) scheduler.scheduleRecoveryRetry();
    } finally {
      scheduler.endRecovery();
    }
  };
  const scheduler = createPendingTimerScheduler({
    now: deps.now,
    onDue: (groupId, entryId) =>
      deliverDuePending(deps, groupId, entryId, {
        reschedule: (sendAtIso) => { scheduler.schedule(groupId, entryId, sendAtIso); },
        scheduleRetry: () => { scheduler.scheduleRetry(groupId, entryId); },
        isClosed: scheduler.isClosed,
        unsavedAnswers,
      }),
    onRecover: recover,
    onError: (event, err) => {
      deps.logger.warn(`work_group_answer_${event}`, { errorName: err instanceof Error ? err.name : typeof err });
    },
  });

  const acceptAnswer: WorkGroupAnswerService["acceptAnswer"] = (identity, input, boundAgentId = null) => guard(async () => {
    const caller: AnswerCaller = { identity, agentId: boundAgentId };
    const judged = await judge(deps, caller, input);
    return judged.ok ? { ok: true, output: { caller, input, groupId: judged.output.groupId } } : judged;
  });

  const queuePendingAnswer = async (
    caller: AnswerCaller,
    groupId: InboxGroupId,
    open: OpenAsk,
    input: AnswerInput,
  ): Promise<WorkGroupResult<AnswerOutput>> => {
    const state = inspectAnswerState({ groupId, entry: open.entry, unsavedAnswers, nowMs: deps.now().getTime() });
    if (state.state === "pending_waiting" || state.state === "pending_due") {
      scheduler.schedule(groupId, open.entry.id, state.pending.sendAt);
      return { ok: true, output: forCaller(caller.identity, { status: "pending", entry: open.entry }) };
    }
    const undoSeconds = (await deps.getOrchestration?.())?.limits.answerUndoSeconds ?? DEFAULT_ORCHESTRATION_LIMITS.answerUndoSeconds;
    const acceptedAtMs = deps.now().getTime();
    const pending: InboxPending = {
      text: input.text, by: open.by, version: open.entry.ask?.version ?? 1,
      acceptedAt: new Date(acceptedAtMs).toISOString(), sendAt: new Date(acceptedAtMs + undoSeconds * 1000).toISOString(), toLiaison: input.toLiaison === true,
    };
    // Schedule before writing so a lost reply after a successful write still delivers on time.
    scheduler.schedule(groupId, open.entry.id, pending.sendAt);
    const updated = await writePending(deps, groupId, open.entry.id, pending);
    if (updated === null) {
      scheduler.cancel(groupId, open.entry.id);
      return notFoundErr(open.entry.id);
    }
    pushInboxChanged(deps, { projectId: projectOfAsk(open), groupId });
    return { ok: true, output: forCaller(caller.identity, { status: "pending", entry: updated }) };
  };

  const deliverAnswer: WorkGroupAnswerService["deliverAnswer"] = (accepted) => guard(async () => {
    const { caller, input, groupId } = accepted;
    return runInAskLane(deps.herdrClient, groupId, input.entryId, async (): Promise<WorkGroupResult<AnswerOutput>> => {
      const judged = await judge(deps, caller, { ...input, groupId });
      if (!judged.ok) return judged;
      if (judged.output.status === "settled") return { ok: true, output: forCaller(caller.identity, judged.output.output) };
      const open = judged.output.ask;
      if (input.notFound === true) {
        const updated = await writeNotFound(deps, groupId, open.entry.id, deps.now().toISOString(), input.text);
        if (updated === null) return notFoundErr(open.entry.id);
        pushInboxChanged(deps, { projectId: projectOfAsk(open), groupId });
        return { ok: true, output: forCaller(caller.identity, { status: "not_found", entry: updated }) };
      }
      const state = inspectAnswerState({ groupId, entry: open.entry, unsavedAnswers, nowMs: deps.now().getTime() });
      if (state.state === "sent_unsaved") {
        const recorded = await tryRecordUnsavedAnswer(deps, open, state, unsavedAnswers, () => { scheduler.cancel(groupId, open.entry.id); });
        return recorded.ok ? { ok: true, output: forCaller(caller.identity, recorded.output) } : recorded;
      }
      if (input.undoable === true) return queuePendingAnswer(caller, groupId, open, input);
      const sent = await sendThenRecord(deps, open, input.text);
      if (!sent.ok) return sent;
      if (open.entry.pending !== undefined) unsavedAnswers.delete(unsavedAnswerKey(groupId, open.entry.id, open.entry.pending.acceptedAt));
      scheduler.cancel(groupId, open.entry.id);
      pushInboxChanged(deps, { projectId: projectOfAsk(open), groupId });
      return { ok: true, output: forCaller(caller.identity, sent.output) };
    });
  });

  const undoAnswer: WorkGroupAnswerService["undoAnswer"] = (identity, input) => guard(async () => {
    if (identity.kind !== "owner") return forbiddenError(identity, UNDO_PROCEDURE);
    return runInAskLane(deps.herdrClient, input.groupId, input.entryId, async (): Promise<WorkGroupResult<UndoAnswerOutput>> => {
      const found = await findInGroup(deps, input.groupId, input.entryId);
      if (!found.ok) return found;
      const ask = found.output;
      const state = inspectAnswerState({ groupId: input.groupId, entry: ask.entry, unsavedAnswers, nowMs: deps.now().getTime() });
      if (state.state === "answered") return { ok: true, output: { status: "already_answered", entry: ask.entry } };
      if (state.state === "sent_unsaved") {
        return tryRecordUnsavedAnswer(deps, ask, state, unsavedAnswers, () => { scheduler.cancel(input.groupId, input.entryId); });
      }
      if (state.state === "none") return { ok: true, output: { status: "nothing_pending", entry: ask.entry } };
      const updated = await clearPending(deps, input.groupId, input.entryId);
      scheduler.cancel(input.groupId, input.entryId);
      if (updated === null) return notFoundErr(input.entryId);
      pushInboxChanged(deps, { projectId: projectOfAsk(ask), groupId: input.groupId });
      return { ok: true, output: { status: "undone", entry: updated } };
    });
  });

  const checkAnswer: WorkGroupAnswerService["checkAnswer"] = (identity, input) => guard(async () => {
    if (identity.kind !== "owner") return forbiddenError(identity, CHECK_PROCEDURE);
    return runInAskLane(deps.herdrClient, input.groupId, input.entryId, async (): Promise<WorkGroupResult<CheckAnswerOutput>> => {
      const [now, found] = await Promise.all([readTerminalsNow(deps), findInGroup(deps, input.groupId, input.entryId)]);
      if (!found.ok) return found;
      const ask = found.output;
      if (ask.entry.kind !== "decide") return invalid("entryId", `Entry "${input.entryId}" is a ${ask.entry.kind} report and does not wait for an answer; send a normal message instead.`);
      if (ask.entry.supersededBy !== undefined) return { ok: true, output: { entry: latestAskVersion(ask) } };
      if (ask.entry.answer !== undefined) return { ok: true, output: { entry: ask.entry } };
      if (ask.entry.pending !== undefined) return invalid("entryId", "Undo the pending answer before requesting a check.");
      const target = resolveAnswerTarget(now, ask, false);
      if (target.status !== "found") return unavailableError("No live AI is available to check this entry.", target.status === "machine_offline" ? "machine_offline" : "nobody_left");
      try {
        await deps.herdrDispatch.sendToTerminal({ terminal: target.recipient.address, text: composeCheckMessage(ask) });
      } catch (err: unknown) {
        deps.logger.warn("work_group_answer_check_failed", { groupId: input.groupId, entryId: input.entryId, ...describeAnswerError(err) });
        return unavailableError("Could not send the check request.", "send_failed");
      }
      const updated = await writeCheck(deps, input.groupId, input.entryId, { askedAt: deps.now().toISOString(), notFoundAt: null, notFoundText: null });
      if (updated === null) return notFoundErr(input.entryId);
      pushInboxChanged(deps, { projectId: projectOfAsk(ask), groupId: input.groupId });
      return { ok: true, output: { entry: updated } };
    });
  });

  const listAsks: WorkGroupAnswerService["listAsks"] = (identity) => guard(async () => {
    if (identity.kind !== "owner") return forbiddenError(identity, LIST_ASKS_PROCEDURE);
    const { inboxes, unreadable } = await readAllInboxes(deps);
    const items = inboxes.flatMap((inbox) => inbox.entries
      .filter((entry) => (isReportedByLead(entry) || inbox.groupId === WORK_GROUP_DISPATCH_INBOX_DOC_GROUP_ID) && describeAsk(entry, inbox.roster) === "waiting")
      .map((entry) => ({ groupId: inbox.groupId, projectId: projectOfAsk({ inbox, entry }), entry })))
      .toSorted((left, right) => Date.parse(left.entry.ask?.since ?? left.entry.time) - Date.parse(right.entry.ask?.since ?? right.entry.time));
    return { ok: true, output: { now: deps.now().toISOString(), items, unreadable: [...unreadable] } };
  });

  return {
    acceptAnswer, deliverAnswer,
    async answer(identity, input, boundAgentId) {
      const accepted = await acceptAnswer(identity, input, boundAgentId);
      return accepted.ok ? deliverAnswer(accepted.output) : accepted;
    },
    undoAnswer, checkAnswer, listAsks,
    start: recover,
    close: () => { scheduler.close(); },
  };
}
