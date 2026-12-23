import { previousTerminalId, type FailureCode, type CoordinatorRegistry, type Stage } from "./coordinator-registry.ts";
import type { ForEntry, ForReplacement, ForTerminal, Instruction, Launch, Of, ReplacementEvent } from "./replacement-record.ts";

/*
 * Step 4 of replacement-machine.ts: the actions, worked out by comparing the registry before and after an event,
 * and the one entry of the two queues that is sent next.
 */

export type ReplacementAction =
  | Of<"start_candidate", ForReplacement & { readonly launch: Launch }>
  | Of<"ask_handoff" | "request_confirmation" | "check_current", ForReplacement & ForTerminal>
  | Of<"assemble_facts", ForReplacement>
  | Of<"send_probe", ForReplacement & ForTerminal & { readonly code: string }>
  | Of<"revoke_credential" | "disconnect_wait" | "close_previous", ForTerminal>
  | Of<"switch_labels", ForReplacement & { readonly from: string | null; readonly to: string }>
  | Of<"close_candidate", ForReplacement & { readonly terminalId: string | null }>
  | Of<"send_instruction", ForEntry & { readonly to: string; readonly code: Instruction["code"] }>
  | Of<"send_message", ForEntry & { readonly to: string; readonly text: string }>
  | Of<"check_delivery", ForEntry & { readonly to: string }>
  | Of<"push", { readonly code: "replacement_failed"; readonly stage: Stage; readonly reason: FailureCode } | { readonly code: "no_coordinator" }>
  | Of<"reread_registry">;

interface Derived {
  readonly registry: CoordinatorRegistry;
  readonly actions: readonly ReplacementAction[];
}

const queued = ({ instructions, messages }: CoordinatorRegistry): number => instructions.length + messages.length;

/** A send that failed waits for the next tick, so only these moments may send the head of the queue. */
function maySend(before: CoordinatorRegistry, after: CoordinatorRegistry, event: ReplacementEvent): boolean {
  if (event.type === "message_received") return queued(before) === 0;
  return isRetryMoment(event) || (event.type === "delivery_confirmed" && queued(after) < queued(before));
}

/** Marks the head of the queue as being sent. Nothing is sent from asking for the note until that is settled. */
function sendNext(registry: CoordinatorRegistry): Derived {
  const { current, instructions, messages, replacement } = registry;
  const held = replacement?.stage === "requesting_handoff" || replacement?.stage === "verifying_takeover";
  if (current === null || current.gone || held || entryInFlight(registry) !== undefined) return { registry, actions: [] };
  const to = current.terminalId;
  const [instruction, ...laterInstructions] = instructions;
  if (instruction !== undefined) {
    const { id, code } = instruction;
    return { registry: { ...registry, instructions: [{ ...instruction, sendingTo: to }, ...laterInstructions] }, actions: [{ type: "send_instruction", to, id, code }] };
  }
  const [message, ...laterMessages] = messages;
  if (message === undefined) return { registry, actions: [] };
  const { id, text } = message;
  return { registry: { ...registry, messages: [{ ...message, sendingTo: to }, ...laterMessages] }, actions: [{ type: "send_message", to, id, text }] };
}

const entryInFlight = ({ instructions, messages }: CoordinatorRegistry): Instruction | CoordinatorRegistry["messages"][number] | undefined =>
  [...instructions, ...messages].find((entry) => entry.sendingTo !== null);

/** Issued once, when the registry first calls for them. */
function calledForOnce({ current, replacement }: CoordinatorRegistry): readonly ReplacementAction[] {
  if (replacement === null) return [];
  const { id: replacementId, candidate, launch, onFacts, probe, stage } = replacement;
  if (stage === "starting_next") {
    if (candidate === null) return [{ type: "start_candidate", replacementId, launch }];
    return current === null ? [] : [{ type: "check_current", replacementId, terminalId: current.terminalId }];
  }
  if (stage === "requesting_handoff") {
    if (onFacts) return [{ type: "assemble_facts", replacementId }];
    return current === null ? [] : [{ type: "ask_handoff", replacementId, terminalId: current.terminalId }];
  }
  if (stage !== "verifying_takeover" || candidate === null || probe === null) return [];
  const { terminalId } = candidate;
  return [{ type: "request_confirmation", replacementId, terminalId }, { type: "send_probe", replacementId, terminalId, code: probe.code }];
}

/** Repeated until the registry stops calling for them. */
function calledForUntilDone(registry: CoordinatorRegistry): readonly ReplacementAction[] {
  const { current, pendingClose, replacement } = registry;
  const closing = pendingClose.map(({ credentialRevoked, terminalId }): ReplacementAction => ({ type: credentialRevoked ? "close_previous" : "revoke_credential", terminalId }));
  if (replacement?.stage === "rolling_back") {
    return [...closing, { type: "close_candidate", replacementId: replacement.id, terminalId: replacement.candidate?.terminalId ?? null }];
  }
  if (replacement?.stage !== "swapping" || current === null) return closing;
  const from = previousTerminalId(registry);
  return [
    ...closing,
    ...(from === null || replacement.waitDisconnected ? [] : [{ type: "disconnect_wait", terminalId: from } as const]),
    ...(replacement.labelsSwitched ? [] : [{ type: "switch_labels", replacementId: replacement.id, from, to: current.terminalId } as const]),
  ];
}

/** Dead, and no replacement under way that began with a living one. A start does not end the vacancy until it succeeds. */
const isVacant = ({ current, replacement }: CoordinatorRegistry): boolean =>
  current?.gone === true && (replacement === null || replacement.kind === "start" || replacement.stage === "rolling_back");

/** The same failure at the same stage as last time is not news; a success in between has cleared the last one. */
function pushes(before: CoordinatorRegistry, after: CoordinatorRegistry): readonly ReplacementAction[] {
  const [last, failure] = [before.lastFailure, after.lastFailure];
  const isNews = failure !== null && (failure.stage !== last?.stage || failure.code !== last.code);
  const becameVacant = isVacant(after) && !isVacant(before);
  return [
    ...(isNews ? [{ type: "push", code: "replacement_failed", stage: failure.stage, reason: failure.code } as const] : []),
    ...(becameVacant ? [{ type: "push", code: "no_coordinator" } as const] : []),
  ];
}

function newlyCalledFor(before: readonly ReplacementAction[], after: readonly ReplacementAction[]): readonly ReplacementAction[] {
  const known = new Set(before.map((action) => JSON.stringify(action)));
  return after.filter((action) => !known.has(JSON.stringify(action)));
}

/** After these two, whatever had been issued and not yet run is lost. */
const isResuming = (event: ReplacementEvent): boolean => event.type === "backend_restarted" || event.type === "promotion_unsettled";
const isRetryMoment = (event: ReplacementEvent): boolean => event.type === "tick" || isResuming(event);

/** What to do about the step from `before` to `after`, and `after` with the entry that is being sent marked. */
export function deriveActions(before: CoordinatorRegistry, after: CoordinatorRegistry, event: ReplacementEvent): Derived {
  const unanswered = isResuming(event) ? entryInFlight(after) : undefined;
  const checks: readonly ReplacementAction[] = unanswered === undefined || unanswered.sendingTo === null
    ? []
    : [{ type: "check_delivery", to: unanswered.sendingTo, id: unanswered.id }];
  const sent = maySend(before, after, event) ? sendNext(after) : { registry: after, actions: [] };
  const actions = [
    ...newlyCalledFor(calledForOnce(before), calledForOnce(after)),
    ...newlyCalledFor(isRetryMoment(event) ? [] : calledForUntilDone(before), calledForUntilDone(after)),
    ...pushes(before, after),
    ...checks,
    ...sent.actions,
  ];
  return { registry: sent.registry, actions };
}
