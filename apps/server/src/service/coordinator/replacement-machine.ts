import type { CoordinatorRegistry } from "./coordinator-registry.ts";
import { deriveActions, type ReplacementAction } from "./replacement-actions.ts";
import { isSameLaunch, record, type ReplacementEvent } from "./replacement-record.ts";
import { advanceStage } from "./replacement-route.ts";

/*
 * Replacing the coordinator, as a pure function: registry + event + time => next registry + what to do.
 *
 * One event goes through four steps:
 * 1. record  (replacement-record.ts) writes down what the event says. It opens a replacement when one is requested, but
 *            never moves it to another stage and never makes another terminal current.
 * 2. route   (replacement-route.ts) looks the stage up in ROUTES. Before the promotion the only ways out are onward
 *            and back; afterwards going back is not a value the table can hold.
 * 3. apply   (replacement-route.ts) makes the move. `promote` alone makes another terminal current, in one registry
 *            with everything that belongs to it.
 * 4. derive  (replacement-actions.ts) works out the actions by comparing the registry before and after, and marks the
 *            queue entry it sends in the registry. So no action is issued that the registry does not account for.
 *
 * The one action from outside these steps is reread_registry: while the registry cannot be read, nothing is decided.
 */

interface AdvanceResult {
  readonly registry: CoordinatorRegistry;
  readonly actions: readonly ReplacementAction[];
  readonly refused: "in_progress" | "current_alive" | null;
}

/** While waiting, a second request joins the first, unless a candidate is already up with other settings. */
function refusalOf({ replacement }: CoordinatorRegistry, event: ReplacementEvent): AdvanceResult["refused"] {
  if (event.type !== "replace_requested" && event.type !== "start_requested") return null;
  if (replacement === null) return event.type === "start_requested" && event.currentAlive ? "current_alive" : null;
  const joins = event.type === "replace_requested" && replacement.stage === "waiting_idle"
    && (replacement.candidate === null || isSameLaunch(replacement.launch, event.launch));
  return joins ? null : "in_progress";
}

export function advanceReplacement(registry: CoordinatorRegistry, event: ReplacementEvent, now: number): AdvanceResult {
  if (event.type === "promotion_unsettled") {
    const { reread } = event;
    if (reread === null) return { registry, actions: [{ type: "reread_registry" }], refused: null };
    return { ...deriveActions(reread, advanceStage(reread, event, now), event), refused: null };
  }
  const refused = refusalOf(registry, event);
  if (refused !== null) return { registry, actions: [], refused };
  const advanced = advanceStage(record(registry, event, now), event, now);
  return { ...deriveActions(registry, advanced, event), refused };
}
