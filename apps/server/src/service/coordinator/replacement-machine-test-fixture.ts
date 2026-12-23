import { parseJson } from "@orca-board/contract";
import { z } from "zod";

/*
 * Contract of the two modules under test. Everything is pure and synchronous.
 *
 * ./coordinator-registry.ts      CoordinatorRegistrySchema (strict Zod schema of CoordinatorRegistry below), coordinatorStanding
 * ./replacement-machine.ts   advanceReplacement(registry, event, now) => { registry, actions, refused }
 *
 * Caller's side of the deal:
 * - It writes the returned registry first and runs the actions only after that write succeeded.
 * - One event at a time per project. `now` and every time in the registry are epoch milliseconds.
 * - Ids, probe codes and limits come in with the request; the machine makes up none of them, except the ids of
 *   its own instructions, which must be unique.
 * - Every send_* and check_delivery is answered once, by delivery_confirmed or delivery_failed.
 * - On backend_restarted and promotion_unsettled it has dropped all actions it had not run yet.
 * - close_candidate also cancels a start_candidate of the same replacement that has not run yet, and finds the
 *   terminal by replacement id when terminalId is null.
 *
 * Machine's side:
 * - A tick, and backend_restarted, repeat what is retried forever: revoke_credential, disconnect_wait,
 *   switch_labels, close_previous, close_candidate, and the send that is waiting at the head of the queue.
 *   A tick never repeats start_candidate, ask_handoff, a push, or a send that has not been answered.
 * - Events that carry an old replacement id, or make no sense in the present stage, change nothing.
 */

type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };
export type Stage =
  | "waiting_idle" | "starting_next" | "requesting_handoff" | "verifying_takeover" | "swapping" | "rolling_back";
/** What the current coordinator is doing. Death is not a condition, it is the event terminal_gone. */
export type CurrentCondition =
  | "idle" | "answering" | "waiting_for_answer" | "quota_exhausted" | "login_expired" | "unreadable";
export type FailureCode =
  | "timed_out" | "backend_restarted" | "candidate_start_failed" | "candidate_mismatch" | "candidate_gone"
  | "promotion_not_written" | "current_alive";
type ReplaceReason = "manual" | "settings_changed" | "nearly_full";

interface Launch { readonly accountId: string; readonly model: string; readonly effort: string | null }
interface Limits {
  /** All waiting for the turn to end is over this long after the request, the second wait included. */
  readonly idleWaitMs: number;
  /** Deadline of starting_next, requesting_handoff and verifying_takeover, each counted from entering it. */
  readonly stepMs: number;
  /** After a failure or an unsuccessful wait, retryNotBefore = now + retryAfterMs. */
  readonly retryAfterMs: number;
}
interface Requested { readonly replacementId: string; readonly launch: Launch; readonly limits: Limits }
interface CoordinatorTerminal { readonly terminalId: string; readonly accountId: string; readonly term: number }
/** Opaque here: written by the current coordinator, or assembled from facts by the backend. */
interface Handoff { readonly origin: "current" | "facts"; readonly body: Json }

interface Replacement {
  readonly id: string;
  readonly kind: "replace" | "start";
  /** "no_coordinator" is the reason of every start. */
  readonly reason: ReplaceReason | "no_coordinator";
  readonly stage: Stage;
  /** Null in swapping and rolling_back, which are retried until done. A deadline is due when now >= deadlineAt. */
  readonly deadlineAt: number | null;
  /** Request time + idleWaitMs, kept because waiting_idle can be entered twice. Null for a start, which never waits. */
  readonly idleDeadlineAt: number | null;
  readonly launch: Launch;
  readonly limits: Limits;
  /**
   * Set by candidate_started. If the current coordinator is busy again by then, the stage goes back to waiting_idle with
   * the candidate kept: messages still go to the current coordinator, and a restart goes on waiting. From there, idle
   * leads to requesting_handoff; whatever sets onFacts leads there too, with assemble_facts and no second candidate.
   * When idleDeadlineAt comes, the candidate is closed through rolling_back, recorded as lastDeferral, not as a failure.
   */
  readonly candidate: { readonly terminalId: string; readonly accountId: string } | null;
  /**
   * The current coordinator will not write the note any more: chosen by the owner, dead, out of quota or logged out.
   * While waiting_idle, and at candidate_started, quota_exhausted and login_expired set it at once, not at the deadline.
   */
  readonly onFacts: boolean;
  /** ask_handoff was issued, so a rollback owes the current coordinator the instruction "not_replaced". */
  readonly currentAsked: boolean;
  /** Only an accepted note is kept. */
  readonly handoff: Handoff | null;
  /** Only a passed confirmation is kept. */
  readonly confirmation: { readonly body: Json } | null;
  /** Null for a start, which is not probed. */
  readonly probe: { readonly code: string; readonly answered: boolean } | null;
  readonly waitDisconnected: boolean;
  readonly labelsSwitched: boolean;
}

/** `sendingTo`: handed to that terminal, answer not in yet. At most one entry of both queues has it set. */
interface Instruction {
  readonly id: string;
  readonly code: "you_are_coordinator" | "not_replaced";
  /** Dropped as soon as the current coordinator has another term. */
  readonly term: number;
  readonly sendingTo: string | null;
}
interface StoredMessage { readonly id: string; readonly text: string; readonly sendingTo: string | null }

export interface CoordinatorRegistry {
  readonly projectId: string;
  /** Null only before the first coordinator ever. A dead one stays here with gone: true until the next one takes over. */
  readonly current: (CoordinatorTerminal & { readonly gone: boolean }) | null;
  /** Oldest first. Independent of `replacement`. */
  readonly pendingClose: readonly (CoordinatorTerminal & { readonly credentialRevoked: boolean })[];
  /** Terminals of the last 20 terms, the current one included, newest last. */
  readonly recentTerminalIds: readonly string[];
  readonly replacement: Replacement | null;
  /** The note of the last successful replacement. */
  readonly lastHandoff: Handoff | null;
  /** Both queues belong to the current coordinator. Instructions go before messages; each is in sending order. */
  readonly instructions: readonly Instruction[];
  readonly messages: readonly StoredMessage[];
  /** Backend notices not handled yet; batchId is null until fetched. Carried along untouched here. */
  readonly notices: readonly { readonly id: string; readonly body: Json; readonly batchId: string | null }[];
  /** Kept apart because they are trimmed differently later. Delivered messages go to `others`. */
  readonly processedIds: { readonly reports: readonly string[]; readonly others: readonly string[] };
  /** Kept until a replacement or start succeeds. */
  readonly lastFailure: { readonly stage: Stage; readonly code: FailureCode; readonly at: number } | null;
  /** The last time waiting_idle ran out, and what the current coordinator was doing. Not a failure. */
  readonly lastDeferral: { readonly current: CurrentCondition; readonly at: number } | null;
  readonly retryNotBefore: number | null;
  /** For automatic replacement. tokens: null means the usage could not be read, which is not 0. */
  readonly usage: { readonly tokens: number | null; readonly at: number } | null;
  readonly thresholdTooHigh: { readonly at: number; readonly tokensBefore: number; readonly swapAtTokens: number } | null;
}

export type ReplacementEvent =
  /** While waiting_idle a second request joins the first; with onFacts it moves on at once.
   *  With a dead current coordinator it is a start in every respect, kind and reason included. */
  | (Requested & { readonly type: "replace_requested"; readonly reason: ReplaceReason; readonly onFacts: boolean; readonly probeCode: string })
  | (Requested & { readonly type: "start_requested"; readonly currentAlive: boolean })
  /**
   * "idle" is the only way to learn that the turn has ended. A note written by the current coordinator is promoted only
   * after an idle tick that came later than the note; with onFacts, or a dead current coordinator, no tick is needed.
   */
  | { readonly type: "tick"; readonly current: CurrentCondition }
  /**
   * `actual` is what really came up; anything unlike `launch` is a candidate_mismatch. `current` is what the current
   * coordinator is doing at that moment: idle is asked for the note at once, the rest see `candidate` and `onFacts`.
   */
  | { readonly type: "candidate_started"; readonly replacementId: string; readonly terminalId: string; readonly actual: Launch; readonly current: CurrentCondition }
  /** Also when it died before candidate_started. */
  | { readonly type: "candidate_start_failed"; readonly replacementId: string }
  | { readonly type: "terminal_gone"; readonly terminalId: string }
  /** Start only, the answer to check_current. alive: true also clears current.gone. */
  | { readonly type: "current_checked"; readonly replacementId: string; readonly alive: boolean }
  /** passed: false changes nothing; it may be submitted again before the deadline. */
  | { readonly type: "handoff_submitted"; readonly replacementId: string; readonly body: Json; readonly passed: boolean }
  | { readonly type: "facts_assembled"; readonly replacementId: string; readonly body: Json }
  | { readonly type: "takeover_confirmed"; readonly replacementId: string; readonly body: Json; readonly passed: boolean }
  | { readonly type: "probe_answered"; readonly replacementId: string; readonly code: string }
  /** The write that makes the candidate current reported an error. `reread` is null while it cannot be read back.
   *  If `reread` shows the candidate as current, go on as after backend_restarted; if not, roll back. */
  | { readonly type: "promotion_unsettled"; readonly reread: CoordinatorRegistry | null }
  | { readonly type: "credential_revoked" | "wait_disconnected" | "previous_closed"; readonly terminalId: string }
  | { readonly type: "labels_switched" | "candidate_closed"; readonly replacementId: string }
  /** An id that is queued or processed already is not stored again. */
  | { readonly type: "message_received"; readonly id: string; readonly text: string }
  /** delivery_failed leaves the entry in place; it is sent again on a later tick, not at once. */
  | { readonly type: "delivery_confirmed" | "delivery_failed"; readonly id: string }
  | { readonly type: "backend_restarted" };

export type ReplacementAction =
  | { readonly type: "start_candidate"; readonly replacementId: string; readonly launch: Launch }
  | { readonly type: "ask_handoff" | "request_confirmation" | "check_current"; readonly replacementId: string; readonly terminalId: string }
  | { readonly type: "assemble_facts"; readonly replacementId: string }
  | { readonly type: "send_probe"; readonly replacementId: string; readonly terminalId: string; readonly code: string }
  | { readonly type: "revoke_credential" | "disconnect_wait" | "close_previous"; readonly terminalId: string }
  | { readonly type: "switch_labels"; readonly replacementId: string; readonly from: string | null; readonly to: string }
  | { readonly type: "close_candidate"; readonly replacementId: string; readonly terminalId: string | null }
  | { readonly type: "send_instruction"; readonly to: string; readonly id: string; readonly code: Instruction["code"] }
  | { readonly type: "send_message"; readonly to: string; readonly id: string; readonly text: string }
  /** After a restart, for the entry that was being sent: look whether it arrived. */
  | { readonly type: "check_delivery"; readonly to: string; readonly id: string }
  | { readonly type: "push"; readonly code: "replacement_failed"; readonly stage: Stage; readonly reason: FailureCode }
  | { readonly type: "push"; readonly code: "no_coordinator" }
  | { readonly type: "reread_registry" };

export interface AdvanceResult {
  readonly registry: CoordinatorRegistry;
  readonly actions: readonly ReplacementAction[];
  readonly refused: "in_progress" | "current_alive" | null;
}
type CoordinatorStanding = "current" | "candidate" | "pending_close" | "former" | "none";
interface CoordinatorModules {
  readonly CoordinatorRegistrySchema: { readonly parse: (raw: unknown) => CoordinatorRegistry };
  readonly coordinatorStanding: (registry: CoordinatorRegistry, terminalId: string) => CoordinatorStanding;
  readonly advanceReplacement: (registry: CoordinatorRegistry, event: ReplacementEvent, now: number) => AdvanceResult;
}

function isCoordinatorModules(loaded: object): loaded is CoordinatorModules {
  return typeof Reflect.get(loaded, "CoordinatorRegistrySchema") === "object"
    && typeof Reflect.get(loaded, "coordinatorStanding") === "function"
    && typeof Reflect.get(loaded, "advanceReplacement") === "function";
}
export async function loadCoordinatorModules(): Promise<CoordinatorModules> {
  const registryModule: unknown = await import("./coordinator-registry.ts");
  const machineModule: unknown = await import("./replacement-machine.ts");
  const loaded: object = Object.assign({}, registryModule, machineModule);
  if (!isCoordinatorModules(loaded)) throw new Error("expected CoordinatorRegistrySchema, coordinatorStanding and advanceReplacement to be exported");
  return loaded;
}

export const FIRST = "m1:first-coordinator";
export const LIMITS: Limits = { idleWaitMs: 1_800_000, stepMs: 180_000, retryAfterMs: 1_800_000 };
export const LAUNCH: Launch = { accountId: "account-b", model: "claude-opus-5-6", effort: "high" };
/** The fake terminal a replacement starts. */
export function candidateOf(replacementId: string): string {
  return `m1:candidate-${replacementId}`;
}
export function probeCodeOf(replacementId: string): string {
  return `probe-${replacementId}`;
}

export function emptyRegistry(): CoordinatorRegistry {
  return {
    projectId: "repo:0123456789abcdef", current: null, pendingClose: [], recentTerminalIds: [], replacement: null,
    lastHandoff: null, instructions: [], messages: [], notices: [], processedIds: { reports: [], others: [] },
    lastFailure: null, lastDeferral: null, retryNotBefore: null, usage: null, thresholdTooHigh: null,
  };
}
export function registryWithCurrent(): CoordinatorRegistry {
  return { ...emptyRegistry(), current: { terminalId: FIRST, accountId: "account-a", term: 1, gone: false }, recentTerminalIds: [FIRST] };
}

export function replaceRequest(replacementId: string, onFacts = false): ReplacementEvent {
  return { type: "replace_requested", replacementId, reason: "manual", onFacts, probeCode: probeCodeOf(replacementId), launch: LAUNCH, limits: LIMITS };
}
export function startRequest(replacementId: string, currentAlive = false): ReplacementEvent {
  return { type: "start_requested", replacementId, currentAlive, launch: LAUNCH, limits: LIMITS };
}

const HELD_STAGES: readonly (Stage | undefined)[] = ["requesting_handoff", "verifying_takeover"];
const MAX_STEPS = 400;

/** Fake terminals and backend around the machine: stores the registry as JSON, runs the actions, feeds the answers back. */
export class CoordinatorWorld {
  registry: CoordinatorRegistry;
  now = 1_766_000_000_000;
  /** What the current coordinator is doing, as of the last tick. */
  condition: CurrentCondition = "idle";
  pending: ReplacementAction[] = [];
  /** Action types that run into the void: nothing happens and no answer comes. */
  readonly muted = new Set<ReplacementAction["type"]>();
  /** Terminals sitting at a prompt: nothing can be sent to them. */
  readonly blocked = new Set<string>();
  readonly alive: Set<string>;
  readonly pushes: ReplacementAction[] = [];
  /** "revoke <terminal>" and "close <terminal>" in the order they happened. */
  readonly trace: string[] = [];
  /** Rules that hold in every scenario, broken ones listed here. */
  readonly violations: string[] = [];
  readonly deliveries: { readonly to: string; readonly id: string; readonly content: string }[] = [];
  private readonly modules: CoordinatorModules;

  constructor(modules: CoordinatorModules, registry: CoordinatorRegistry) {
    this.modules = modules;
    this.registry = registry;
    this.alive = new Set(registry.current === null ? [] : [registry.current.terminalId]);
  }

  get stage(): Stage | null {
    return this.registry.replacement?.stage ?? null;
  }

  /** What the machine would answer, without storing it: a write whose outcome is not known yet. */
  preview(event: ReplacementEvent): AdvanceResult {
    return this.modules.advanceReplacement(this.registry, event, this.now);
  }

  feed(event: ReplacementEvent): AdvanceResult {
    const result = this.preview(event);
    this.registry = this.modules.CoordinatorRegistrySchema.parse(parseJson(JSON.stringify(result.registry), z.unknown()));
    if (event.type === "backend_restarted" || event.type === "promotion_unsettled") this.pending = [];
    for (const action of result.actions) this.enqueue(action);
    return result;
  }

  tick(current: CurrentCondition = "idle", afterMs = 1_000): AdvanceResult {
    this.now += afterMs;
    this.condition = current;
    return this.feed({ type: "tick", current });
  }

  /** A tick at exactly the deadline of the present stage, or `earlyMs` before it. */
  tickAtDeadline(current: CurrentCondition, earlyMs = 0): AdvanceResult {
    const deadlineAt = this.registry.replacement?.deadlineAt ?? null;
    if (deadlineAt === null) throw new Error(`stage ${String(this.stage)} has no deadline`);
    return this.tick(current, deadlineAt - earlyMs - this.now);
  }

  restart(): AdvanceResult {
    return this.feed({ type: "backend_restarted" });
  }

  die(terminalId: string): AdvanceResult {
    this.alive.delete(terminalId);
    return this.feed({ type: "terminal_gone", terminalId });
  }

  receive(...texts: readonly string[]): void {
    for (const text of texts) this.feed({ type: "message_received", id: `id of ${text}`, text });
  }

  received(terminalId: string): readonly string[] {
    return this.deliveries.filter((delivery) => delivery.to === terminalId).map((delivery) => delivery.content);
  }

  /** Runs one pending action and returns its answer without feeding it. */
  perform(index = 0): ReplacementEvent | null {
    const [action] = this.pending.splice(index, 1);
    return action === undefined || this.muted.has(action.type) ? null : this.answer(action);
  }

  runNext(): void {
    const reply = this.perform();
    if (reply !== null) this.feed(reply);
  }

  runPending(): void {
    for (let step = 0; this.pending.length > 0; step += 1) {
      if (step > MAX_STEPS) throw new Error(`actions never end: ${JSON.stringify(this.pending)}`);
      this.runNext();
    }
  }

  /** Runs actions, and ticks with an idle coordinator, up to the moment `stage` is entered. */
  reach(stage: Stage): void {
    for (let step = 0; this.stage !== stage; step += 1) {
      if (step > MAX_STEPS) throw new Error(`never reached ${stage}, stuck in ${String(this.stage)}`);
      if (this.pending.length > 0) this.runNext();
      else this.tick();
    }
  }

  /** Lets everything that can happen happen; far too short for any deadline. */
  settle(): void {
    for (let round = 0; round < 8; round += 1) {
      this.runPending();
      this.tick();
    }
    this.runPending();
  }

  private enqueue(action: ReplacementAction): void {
    if (action.type === "send_message" && HELD_STAGES.includes(this.registry.replacement?.stage)) {
      this.violations.push(`message ${action.id} sent while messages are held`);
    }
    if ((action.type === "send_message" || action.type === "send_instruction") && action.to !== this.registry.current?.terminalId) {
      this.violations.push(`${action.id} sent to ${action.to}, which is not the current coordinator`);
    }
    const once = action.type === "send_message" || action.type === "send_instruction" || action.type === "push";
    const same = JSON.stringify(action);
    if (once || !this.pending.some((other) => JSON.stringify(other) === same)) this.pending.push(action);
  }

  private answer(action: ReplacementAction): ReplacementEvent | null {
    switch (action.type) {
      case "start_candidate": {
        const terminalId = candidateOf(action.replacementId);
        this.alive.add(terminalId);
        return { type: "candidate_started", replacementId: action.replacementId, terminalId, actual: action.launch, current: this.condition };
      }
      case "ask_handoff": return this.ifAlive(action.terminalId, { type: "handoff_submitted", replacementId: action.replacementId, body: { by: action.terminalId }, passed: true });
      case "assemble_facts": return { type: "facts_assembled", replacementId: action.replacementId, body: { by: "backend" } };
      case "request_confirmation": return this.ifAlive(action.terminalId, { type: "takeover_confirmed", replacementId: action.replacementId, body: { by: action.terminalId }, passed: true });
      case "send_probe": return this.ifAlive(action.terminalId, { type: "probe_answered", replacementId: action.replacementId, code: action.code });
      case "check_current": return { type: "current_checked", replacementId: action.replacementId, alive: this.alive.has(action.terminalId) };
      case "revoke_credential":
        this.trace.push(`revoke ${action.terminalId}`);
        return { type: "credential_revoked", terminalId: action.terminalId };
      case "disconnect_wait": return { type: "wait_disconnected", terminalId: action.terminalId };
      case "switch_labels": return { type: "labels_switched", replacementId: action.replacementId };
      case "close_previous":
        this.close(action.terminalId);
        if (!this.trace.includes(`revoke ${action.terminalId}`)) this.violations.push(`${action.terminalId} closed before its credential was revoked`);
        return { type: "previous_closed", terminalId: action.terminalId };
      case "close_candidate":
        this.pending = this.pending.filter((other) => other.type !== "start_candidate" || other.replacementId !== action.replacementId);
        this.close(candidateOf(action.replacementId));
        return { type: "candidate_closed", replacementId: action.replacementId };
      case "send_instruction": return this.deliver(action.to, action.id, action.code);
      case "send_message": return this.deliver(action.to, action.id, action.text);
      case "check_delivery": return { type: this.deliveries.some(({ id, to }) => id === action.id && to === action.to) ? "delivery_confirmed" : "delivery_failed", id: action.id };
      case "push":
        this.pushes.push(action);
        return null;
      case "reread_registry": return null;
    }
  }

  private ifAlive(terminalId: string, reply: ReplacementEvent): ReplacementEvent | null {
    return this.alive.has(terminalId) ? reply : null;
  }

  private close(terminalId: string): void {
    if (terminalId === this.registry.current?.terminalId) this.violations.push(`closed the current coordinator ${terminalId}`);
    if (this.alive.delete(terminalId)) this.trace.push(`close ${terminalId}`);
  }

  private deliver(to: string, id: string, content: string): ReplacementEvent {
    if (!this.alive.has(to) || this.blocked.has(to)) return { type: "delivery_failed", id };
    this.deliveries.push({ to, id, content });
    return { type: "delivery_confirmed", id };
  }
}

export async function createWorld(registry: CoordinatorRegistry = registryWithCurrent()): Promise<CoordinatorWorld> {
  return new CoordinatorWorld(await loadCoordinatorModules(), registry);
}

/** Replacement "r1" of the first coordinator, just arrived in `stage`; the actions of that stage are still pending. */
export async function worldAt(stage: Exclude<Stage, "rolling_back">): Promise<CoordinatorWorld> {
  const world = await createWorld();
  world.feed(replaceRequest("r1"));
  world.reach(stage);
  return world;
}

/** Replacement "r1" back in waiting_idle: candidate is up, but the first coordinator has started another turn. */
export async function worldWaitingAgain(): Promise<CoordinatorWorld> {
  const world = await worldAt("starting_next");
  world.tick("answering");
  world.runNext();
  return world;
}
