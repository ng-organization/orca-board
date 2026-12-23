import { previousTerminalId, type CurrentCondition, type CoordinatorRegistry, type Replacement, type Stage } from "./coordinator-registry.ts";

/*
 * Step 1 of replacement-machine.ts: the events, and writing down what each of them says.
 * A request opens the replacement in its first stage, and giving up on the note can extend the deadline. Apart from
 * that nothing here moves a replacement to another stage, and nothing here makes another terminal current.
 */

type Json = NonNullable<CoordinatorRegistry["lastHandoff"]>["body"];
export type Launch = Replacement["launch"];
export type Instruction = CoordinatorRegistry["instructions"][number];
export type Of<Type extends string, Rest = unknown> = Rest & { readonly type: Type };
export interface ForReplacement { readonly replacementId: string }
export interface ForTerminal { readonly terminalId: string }
export interface ForEntry { readonly id: string }
interface Request extends ForReplacement { readonly launch: Launch; readonly limits: Replacement["limits"] }
interface Submission extends ForReplacement { readonly body: Json; readonly passed: boolean }

type ReplaceRequested = Of<"replace_requested", Request & {
  readonly reason: Exclude<Replacement["reason"], "no_coordinator">; readonly onFacts: boolean; readonly probeCode: string;
}>;
type StartRequested = Of<"start_requested", Request & { readonly currentAlive: boolean }>;
type CandidateStarted = Of<"candidate_started", ForReplacement & ForTerminal & { readonly actual: Launch; readonly current: CurrentCondition }>;
type ProgressEvent =
  | CandidateStarted
  | Of<"handoff_submitted" | "takeover_confirmed", Submission>
  | Of<"facts_assembled", ForReplacement & { readonly body: Json }>
  | Of<"probe_answered", ForReplacement & { readonly code: string }>
  | Of<"labels_switched", ForReplacement>;
type StageEvent =
  | ProgressEvent
  | ReplaceRequested
  | StartRequested
  | Of<"tick", { readonly current: CurrentCondition }>
  | Of<"candidate_start_failed" | "candidate_closed", ForReplacement>
  | Of<"current_checked", ForReplacement & { readonly alive: boolean }>
  | Of<"terminal_gone" | "credential_revoked" | "wait_disconnected" | "previous_closed", ForTerminal>
  | Of<"message_received", ForEntry & { readonly text: string }>
  | Of<"delivery_confirmed" | "delivery_failed", ForEntry>
  | Of<"backend_restarted">;
export type ReplacementEvent = StageEvent | Of<"promotion_unsettled", { readonly reread: CoordinatorRegistry | null }>;

/** The only stage in which each of these events means anything. */
const MEANT_FOR: Readonly<Record<ProgressEvent["type"], Stage>> = {
  candidate_started: "starting_next",
  handoff_submitted: "requesting_handoff",
  facts_assembled: "requesting_handoff",
  takeover_confirmed: "verifying_takeover",
  probe_answered: "verifying_takeover",
  labels_switched: "swapping",
};

export function record(registry: CoordinatorRegistry, event: StageEvent, now: number): CoordinatorRegistry {
  const { current, replacement, pendingClose } = registry;
  switch (event.type) {
    case "replace_requested":
      if (replacement === null) return { ...registry, replacement: newReplacement(registry, event, now) };
      return joinWaiting(registry, replacement, event, now);
    case "start_requested":
      return { ...registry, current: current === null ? null : { ...current, gone: true }, replacement: newReplacement(registry, event, now) };
    case "tick": return isTimeToGiveUp(replacement, event.current, now) ? giveUpOnNote(registry, now) : registry;
    case "terminal_gone":
      if (current?.terminalId !== event.terminalId) return registry;
      return giveUpOnNote({ ...registry, current: { ...current, gone: true } }, now);
    case "credential_revoked":
      return { ...registry, pendingClose: pendingClose.map((old) => (old.terminalId === event.terminalId ? { ...old, credentialRevoked: true } : old)) };
    case "previous_closed":
      return { ...registry, pendingClose: pendingClose.filter((old) => old.terminalId !== event.terminalId || !old.credentialRevoked) };
    case "wait_disconnected":
      if (replacement?.stage !== "swapping" || previousTerminalId(registry) !== event.terminalId) return registry;
      return { ...registry, replacement: { ...replacement, waitDisconnected: true } };
    case "message_received": return store(registry, event.id, event.text);
    case "delivery_confirmed":
    case "delivery_failed":
      return settleDelivery(registry, event.id, event.type === "delivery_confirmed");
    case "candidate_start_failed":
    case "candidate_closed":
    case "current_checked":
    case "backend_restarted":
      return registry;
    case "candidate_started":
    case "handoff_submitted":
    case "facts_assembled":
    case "takeover_confirmed":
    case "probe_answered":
    case "labels_switched":
      if (replacement?.id !== event.replacementId || replacement.stage !== MEANT_FOR[event.type]) return registry;
      return { ...registry, replacement: { ...replacement, ...progress(replacement, event) } };
  }
}

function progress({ candidate, onFacts, probe }: Replacement, event: ProgressEvent): Partial<Replacement> {
  switch (event.type) {
    case "candidate_started":
      if (candidate !== null) return {};
      return { candidate: { terminalId: event.terminalId, accountId: event.actual.accountId }, onFacts: onFacts || cannotWrite(event.current) };
    case "handoff_submitted": return event.passed && !onFacts ? { handoff: { origin: "current", body: event.body } } : {};
    case "facts_assembled": return onFacts ? { handoff: { origin: "facts", body: event.body } } : {};
    case "takeover_confirmed": return event.passed ? { confirmation: { body: event.body } } : {};
    case "probe_answered": return probe?.code === event.code ? { probe: { ...probe, answered: true } } : {};
    case "labels_switched": return { labelsSwitched: true };
  }
}

/** With no living coordinator there is nothing to hand over, so either request becomes the same start. */
function newReplacement({ current }: CoordinatorRegistry, event: ReplaceRequested | StartRequested, now: number): Replacement {
  const { launch, limits, replacementId: id } = event;
  const blank = { id, launch, limits, candidate: null, currentAsked: false, handoff: null, confirmation: null, waitDisconnected: false, labelsSwitched: false };
  if (event.type === "start_requested" || current === null || current.gone) {
    return { ...blank, kind: "start", reason: "no_coordinator", stage: "starting_next", deadlineAt: now + limits.stepMs, idleDeadlineAt: null, onFacts: true, probe: null };
  }
  const idleDeadlineAt = now + limits.idleWaitMs;
  const probe = { code: event.probeCode, answered: false };
  return { ...blank, kind: "replace", reason: event.reason, stage: "waiting_idle", deadlineAt: idleDeadlineAt, idleDeadlineAt, onFacts: event.onFacts, probe };
}

/** The same replacement goes on: only the settings follow the newer request, and only `refusalOf` lets it come this far. */
function joinWaiting(registry: CoordinatorRegistry, replacement: Replacement, event: ReplaceRequested, now: number): CoordinatorRegistry {
  const joined = { ...registry, replacement: { ...replacement, launch: event.launch } };
  return event.onFacts ? giveUpOnNote(joined, now) : joined;
}

/** Assembling the facts instead gets a full step of its own, however late the current coordinator dropped out. */
function giveUpOnNote(registry: CoordinatorRegistry, now: number): CoordinatorRegistry {
  const { replacement } = registry;
  if (replacement === null || replacement.onFacts || replacement.stage === "swapping" || replacement.stage === "rolling_back") return registry;
  const deadlineAt = replacement.stage === "requesting_handoff" ? now + replacement.limits.stepMs : replacement.deadlineAt;
  return { ...registry, replacement: { ...replacement, onFacts: true, deadlineAt } };
}

const cannotWrite = (current: CurrentCondition): boolean => current === "quota_exhausted" || current === "login_expired";
/** While waiting there is no point in waiting on; later the current coordinator may still be writing until the deadline. */
const isTimeToGiveUp = (replacement: Replacement | null, current: CurrentCondition, now: number): boolean =>
  cannotWrite(current) && (replacement?.stage === "waiting_idle" || isOverdue(replacement, now));
export const isSameLaunch = (a: Launch, b: Launch): boolean => a.accountId === b.accountId && a.model === b.model && a.effort === b.effort;
export const isOverdue = (replacement: Replacement | null, now: number): boolean => replacement !== null && replacement.deadlineAt !== null && now >= replacement.deadlineAt;

function store(registry: CoordinatorRegistry, id: string, text: string): CoordinatorRegistry {
  const { messages, processedIds } = registry;
  const known = messages.some((message) => message.id === id) || processedIds.others.includes(id) || processedIds.reports.includes(id);
  return known ? registry : { ...registry, messages: [...messages, { id, text, sendingTo: null }] };
}

/** An answer counts only for the entry that is being sent. */
function settleDelivery(registry: CoordinatorRegistry, id: string, delivered: boolean): CoordinatorRegistry {
  const { instructions, messages, processedIds } = registry;
  const settle = <Entry extends Instruction | CoordinatorRegistry["messages"][number]>(queue: readonly Entry[]): readonly Entry[] =>
    queue.flatMap((entry) => {
      if (entry.id !== id || entry.sendingTo === null) return [entry];
      return delivered ? [] : [{ ...entry, sendingTo: null }];
    });
  const left = settle(messages);
  const others = left.length < messages.length ? [...processedIds.others, id] : processedIds.others;
  return { ...registry, instructions: settle(instructions), messages: left, processedIds: { ...processedIds, others } };
}
