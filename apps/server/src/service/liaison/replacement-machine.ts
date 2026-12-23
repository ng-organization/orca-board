import type { LiaisonRegistry } from "./liaison-registry.ts";
import { deriveActions, type ReplacementAction } from "./replacement-actions.ts";
import { record, type ReplacementEvent } from "./replacement-record.ts";
import { advanceStage } from "./replacement-route.ts";

/*
 * Replacing the liaison, as a pure function: registry + event + time => next registry + what to do.
 *
 * One event goes through four steps, and each step is the only one that may do its part:
 * 1. record  (replacement-record.ts) writes down what the event says. It never changes the stage or who is current.
 * 2. route   (replacement-route.ts) looks the stage up in ROUTES. Before the promotion the only ways out are onward
 *            and back; afterwards going back is not a value the table can hold.
 * 3. apply   (replacement-route.ts) makes the move. `promote` alone replaces `current`, in one registry with
 *            everything that belongs to it.
 * 4. derive  (replacement-actions.ts) works out the actions by comparing the registry before and after. Nothing else
 *            issues an action, so none can be issued that the registry does not already account for.
 */

interface AdvanceResult {
  readonly registry: LiaisonRegistry;
  readonly actions: readonly ReplacementAction[];
  readonly refused: "in_progress" | "current_alive" | null;
}

function refusalOf({ replacement }: LiaisonRegistry, event: ReplacementEvent): AdvanceResult["refused"] {
  if (event.type !== "replace_requested" && event.type !== "start_requested") return null;
  if (replacement !== null) return event.type === "replace_requested" && replacement.stage === "waiting_idle" ? null : "in_progress";
  return event.type === "start_requested" && event.currentAlive ? "current_alive" : null;
}

export function advanceReplacement(registry: LiaisonRegistry, event: ReplacementEvent, now: number): AdvanceResult {
  const refused = refusalOf(registry, event);
  if (refused !== null) return { registry, actions: [], refused };
  if (event.type === "promotion_unsettled" && event.reread === null) return { registry, actions: [{ type: "reread_registry" }], refused };

  const before = event.type === "promotion_unsettled" && event.reread !== null ? event.reread : registry;
  const recorded = event.type === "promotion_unsettled" ? before : record(before, event, now);
  const advanced = advanceStage(recorded, event, now);
  return { ...deriveActions(before, advanced, event), refused };
}
