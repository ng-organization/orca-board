import {
  previousTerminalId, type CurrentCondition, type FailureCode, type CoordinatorRegistry, type Replacement, type Stage,
} from "./coordinator-registry.ts";
import { isOverdue, isSameLaunch, type Instruction, type ReplacementEvent } from "./replacement-record.ts";

/*
 * Steps 2 and 3 of replacement-machine.ts: ROUTES says where every stage can go, the functions below it make the move.
 */

const RECENT_TERMS = 20;

type StageBeforePromotion = Exclude<Stage, "swapping" | "rolling_back">;
type MoveBeforePromotion =
  | { readonly to: "stay" | StageBeforePromotion }
  | { readonly to: "promoted"; readonly candidate: NonNullable<Replacement["candidate"]> }
  | { readonly to: "deferred"; readonly current: CurrentCondition }
  | { readonly to: "failed"; readonly code: FailureCode };
type MoveAfterwards = { readonly to: "stay" | "finished" };

/** What this one event showed, apart from what `record` has written down. */
interface Seen {
  /** From a tick or candidate_started, otherwise null. */
  readonly current: CurrentCondition | null;
  /** The deadline has come. Only a tick can tell, because only a tick says why nothing happened. */
  readonly overdue: boolean;
  readonly trouble: FailureCode | null;
  /** For a start: it is certain that no other coordinator is alive. */
  readonly nobodyAlive: boolean;
  readonly currentGone: boolean;
  readonly previousRevoked: boolean;
  readonly candidateClosed: boolean;
}

const STAY = { to: "stay" } as const;
const unlessOverdue = (seen: Seen): MoveBeforePromotion => (seen.overdue ? { to: "failed", code: "timed_out" } : STAY);

const ROUTES: {
  readonly [S in Stage]: (seen: Seen, replacement: Replacement) =>
    S extends StageBeforePromotion ? MoveBeforePromotion : MoveAfterwards;
} = {
  waiting_idle: (seen, { candidate, onFacts }) => {
    if (seen.trouble !== null && seen.trouble !== "backend_restarted") return { to: "failed", code: seen.trouble };
    if (onFacts || seen.current === "idle") return { to: candidate === null ? "starting_next" : "requesting_handoff" };
    return seen.overdue && seen.current !== null ? { to: "deferred", current: seen.current } : STAY;
  },
  starting_next: (seen, { kind, candidate, onFacts }) => {
    if (seen.trouble !== null) return { to: "failed", code: seen.trouble };
    if (candidate === null) return unlessOverdue(seen);
    if (kind === "start") return seen.nobodyAlive ? { to: "promoted", candidate } : unlessOverdue(seen);
    return { to: onFacts || seen.current === "idle" ? "requesting_handoff" : "waiting_idle" };
  },
  requesting_handoff: (seen, { handoff }) => {
    if (seen.trouble !== null) return { to: "failed", code: seen.trouble };
    return handoff === null ? unlessOverdue(seen) : { to: "verifying_takeover" };
  },
  verifying_takeover: (seen, { candidate, confirmation, probe, onFacts }) => {
    if (seen.trouble !== null) return { to: "failed", code: seen.trouble };
    const verified = candidate !== null && confirmation !== null && probe?.answered === true;
    return verified && (onFacts || seen.current === "idle") ? { to: "promoted", candidate } : unlessOverdue(seen);
  },
  swapping: (seen, { waitDisconnected, labelsSwitched }) =>
    (seen.currentGone || (seen.previousRevoked && waitDisconnected && labelsSwitched) ? { to: "finished" } : STAY),
  rolling_back: (seen) => (seen.candidateClosed ? { to: "finished" } : STAY),
};

function see(registry: CoordinatorRegistry, event: ReplacementEvent, now: number): Seen {
  const { current, pendingClose, replacement } = registry;
  const previousId = previousTerminalId(registry);
  return {
    current: event.type === "tick" || event.type === "candidate_started" ? event.current : null,
    overdue: event.type === "tick" && isOverdue(replacement, now),
    trouble: replacement === null ? null : troubleFor(replacement, event),
    nobodyAlive: current === null || (event.type === "current_checked" && event.replacementId === replacement?.id && !event.alive),
    currentGone: current?.gone === true,
    previousRevoked: !pendingClose.some((old) => old.terminalId === previousId && !old.credentialRevoked),
    candidateClosed: event.type === "candidate_closed" && event.replacementId === replacement?.id,
  };
}

function troubleFor(replacement: Replacement, event: ReplacementEvent): FailureCode | null {
  if (event.type === "backend_restarted") return "backend_restarted";
  if (event.type === "promotion_unsettled") return "promotion_not_written";
  const { candidate, id, kind, launch, stage } = replacement;
  if (event.type === "terminal_gone") return candidate?.terminalId === event.terminalId ? "candidate_gone" : null;
  if (!("replacementId" in event) || event.replacementId !== id || stage !== "starting_next") return null;
  if (event.type === "candidate_start_failed") return candidate === null ? "candidate_start_failed" : null;
  if (event.type === "candidate_started") return isSameLaunch(launch, event.actual) ? null : "candidate_mismatch";
  return event.type === "current_checked" && event.alive && kind === "start" && candidate !== null ? "current_alive" : null;
}

export function advanceStage(registry: CoordinatorRegistry, event: ReplacementEvent, now: number): CoordinatorRegistry {
  const { replacement } = registry;
  if (replacement === null) return registry;
  const move = ROUTES[replacement.stage](see(registry, event, now), replacement);
  switch (move.to) {
    case "stay": return registry;
    case "finished": return { ...registry, replacement: null };
    case "promoted": return promote(registry, replacement, move.candidate);
    case "deferred": return defer(registry, replacement, move.current, now);
    case "failed": return rollBack(registry, replacement, move.code, now);
    case "waiting_idle":
      return { ...registry, replacement: { ...replacement, stage: move.to, deadlineAt: replacement.idleDeadlineAt } };
    case "starting_next":
    case "requesting_handoff":
    case "verifying_takeover": {
      const currentAsked = replacement.currentAsked || (move.to === "requesting_handoff" && !replacement.onFacts);
      return { ...registry, replacement: { ...replacement, stage: move.to, deadlineAt: now + replacement.limits.stepMs, currentAsked } };
    }
  }
}

function promote(registry: CoordinatorRegistry, replacement: Replacement, candidate: NonNullable<Replacement["candidate"]>): CoordinatorRegistry {
  const previous = registry.current;
  const term = (previous?.term ?? 0) + 1;
  const retired = previous === null
    ? []
    : [{ terminalId: previous.terminalId, accountId: previous.accountId, term: previous.term, credentialRevoked: false }];
  return {
    ...registry,
    current: { ...candidate, term, gone: false },
    pendingClose: [...registry.pendingClose, ...retired],
    recentTerminalIds: [...registry.recentTerminalIds, candidate.terminalId].slice(-RECENT_TERMS),
    replacement: { ...replacement, stage: "swapping", deadlineAt: null, waitDisconnected: previous === null },
    lastHandoff: replacement.handoff ?? registry.lastHandoff,
    // Whatever else was queued here was meant for an earlier term.
    instructions: [{ id: `${replacement.id}:you_are_coordinator`, code: "you_are_coordinator", term, sendingTo: null }],
    lastFailure: null,
    lastDeferral: null,
    retryNotBefore: null,
    // Measured on the previous coordinator; the new one counts from its own.
    usage: null,
  };
}

function rollBack(registry: CoordinatorRegistry, replacement: Replacement, code: FailureCode, now: number): CoordinatorRegistry {
  const { current } = registry;
  const apology: readonly Instruction[] = current !== null && replacement.currentAsked
    ? [{ id: `${replacement.id}:not_replaced`, code: "not_replaced", term: current.term, sendingTo: null }]
    : [];
  return {
    ...registry,
    current: current !== null && code === "current_alive" ? { ...current, gone: false } : current,
    replacement: { ...replacement, stage: "rolling_back", deadlineAt: null },
    instructions: [...registry.instructions, ...apology],
    lastFailure: { stage: replacement.stage, code, at: now },
    retryNotBefore: now + replacement.limits.retryAfterMs,
  };
}

function defer(registry: CoordinatorRegistry, replacement: Replacement, current: CurrentCondition, now: number): CoordinatorRegistry {
  return {
    ...registry,
    replacement: replacement.candidate === null ? null : { ...replacement, stage: "rolling_back", deadlineAt: null },
    lastDeferral: { current, at: now },
    retryNotBefore: now + replacement.limits.retryAfterMs,
  };
}
