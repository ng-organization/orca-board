import { isDeepStrictEqual } from "node:util";
import type { HerdrDispatchPort } from "../../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../../adapters/herdr-types.ts";
import type { ServerLogger } from "../../adapters/logger.ts";
import { casUpdateDoc, readDocOrNull } from "../work-group-doc-cas.ts";
import type { CoordinatorRegistry } from "./coordinator-registry.ts";
import {
  coordinatorRegistryDocName, emptyRegistry, hasRoomForNewMessage, parseStoredRegistry, REGISTRY_UPGRADES, toStoredValue,
} from "./coordinator-registry-doc.ts";
import type { ReplacementAction } from "./replacement-actions.ts";
import { advanceReplacement } from "./replacement-machine.ts";
import type { ReplacementEvent } from "./replacement-record.ts";

/*
 * Keeps the coordinator registry of every project in herdr-core and feeds it the events, one at a time per project.
 *
 * An event is read-decide-write, tried until it is certain which write took place; only then are the actions of that
 * write handed out. A write that reports an error may have landed, may still land, or may be gone. Every write tried
 * therefore carries an id of its own, and the next read settles it:
 * - the stored id is that of a write tried here: that write took place, whatever has been reported about it;
 * - any other id: decide again on what was read. All writes tried on an older version are refused from the next write
 *   on, so one that is late either wins and is recognized, or never lands.
 * - no answer: read again later. Until then nothing is handed out and later events of the project wait.
 * A promotion that is not found again is not tried again but rolled back, see promotion_unsettled. The event behind it
 * is spent by that, which is harmless unless it was the death of the current coordinator: see `settlePromotion`.
 */

const MAX_CONFLICTS = 8;
const FIRST_RETRY_MS = 500;
const MAX_RETRY_MS = 30_000;

type StoreEvent = Exclude<ReplacementEvent, { readonly type: "promotion_unsettled" }>;
type Unusable =
  | { readonly state: "unreachable" | "damaged" | "project_mismatch" }
  | { readonly state: "too_new"; readonly format: number };
type RegistryReading =
  | Unusable
  | { readonly state: "none" }
  | { readonly state: "found"; readonly registry: CoordinatorRegistry };

type AdvanceResult = ReturnType<typeof advanceReplacement>;
interface Applied {
  readonly outcome: "applied";
  readonly actions: readonly ReplacementAction[];
  readonly refused: AdvanceResult["refused"];
  /** After a promotion that was not written: every action of this project that has not run yet is to be dropped. */
  readonly dropEarlierActions: boolean;
}
/** Everything but "applied" leaves the document as it is. "full" turns away a new message. */
type ApplyResult = Applied | { readonly outcome: "full" | Unusable["state"] };

interface StoreDeps {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  /** Epoch milliseconds. */
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  /** Another value on every call, in every process. */
  readonly randomId: () => string;
  readonly logger?: Pick<ServerLogger, "warn">;
}
interface CoordinatorRegistryStore {
  readonly read: (projectId: string) => Promise<RegistryReading>;
  /** Resolves when the outcome is certain, however long that takes. Run the actions only then, and once. */
  readonly apply: (projectId: string, event: StoreEvent) => Promise<ApplyResult>;
}

/** One event on its way into the registry, over all its tries. */
interface Submission {
  readonly projectId: string;
  readonly docName: string;
  readonly event: StoreEvent;
  /** By write id: what to answer if that write turns out to have taken place. */
  readonly tried: Map<string, Applied>;
  /** Some write reported an error, so nothing can be answered before the next successful read. */
  uncertain: boolean;
  /** The terminal that write would have made current, if it was a promotion. */
  unsettledPromotion: string | null;
}

interface Decision {
  readonly result: ApplyResult;
  readonly write: { readonly value: unknown; readonly promotes: string | null } | null;
}
type Try =
  | { readonly end: "settled"; readonly result: ApplyResult }
  | { readonly end: "unread" | "conflict"; readonly error: unknown }
  | { readonly end: "write_failed"; readonly error: unknown; readonly promotes: string | null };

const answer = (result: ApplyResult): Decision => ({ result, write: null });

/** `raw` is null when there is no document. The write id is only for the store itself. */
function interpret(raw: unknown, projectId: string): { readonly reading: RegistryReading; readonly writeId: string | null } {
  if (raw === null) return { reading: { state: "none" }, writeId: null };
  const parsed = parseStoredRegistry(raw, REGISTRY_UPGRADES);
  if (parsed.state !== "found") return { reading: parsed, writeId: null };
  const { registry, writeId } = parsed;
  if (registry.projectId !== projectId) return { reading: { state: "project_mismatch" }, writeId: null };
  return { reading: { state: "found", registry }, writeId };
}

/**
 * Rolls back, or goes on if the promotion is there after all. When it was the death of the current coordinator that led
 * to the promotion, that is recorded in the same write: nobody reports it again, and the registry would call the dead
 * one alive. The machine judges it by what was just read: a death it knows of, or that of a former one, changes nothing.
 */
function settlePromotion(reread: CoordinatorRegistry, event: StoreEvent, now: number): AdvanceResult {
  const settled = advanceReplacement(reread, { type: "promotion_unsettled", reread }, now);
  if (event.type !== "terminal_gone") return settled;
  const recorded = advanceReplacement(settled.registry, event, now);
  return { ...recorded, actions: [...settled.actions, ...recorded.actions] };
}

function decide(deps: StoreDeps, submission: Submission, raw: unknown): Decision {
  const { docName, event, projectId, tried, uncertain, unsettledPromotion } = submission;
  const promotionUnsettled = unsettledPromotion !== null;
  const { reading, writeId } = interpret(raw, projectId);
  const settled = writeId === null ? undefined : tried.get(writeId);
  if (settled !== undefined) return answer(settled);
  if (reading.state !== "found" && reading.state !== "none") return answer({ outcome: reading.state });

  const before = reading.state === "found" ? reading.registry : emptyRegistry(projectId);
  const now = deps.now();
  const { registry: after, actions, refused } = promotionUnsettled ? settlePromotion(before, event, now) : advanceReplacement(before, event, now);
  const applied: Applied = { outcome: "applied", actions, refused, dropEarlierActions: promotionUnsettled };
  if (isDeepStrictEqual(after, before)) {
    // Either somebody else did the same, or they wrote on top of ours and the actions of that write are lost. Nothing is
    // lost if the promotion turns out to have been written: all that is left to do is issued again.
    const promoted = unsettledPromotion !== null && before.recentTerminalIds.includes(unsettledPromotion);
    if (uncertain && !promoted) deps.logger?.warn("coordinator_registry_write_overtaken", { docName, event: event.type });
    return answer(applied);
  }
  const nextId = deps.randomId();
  const value = toStoredValue(after, nextId);
  if (after.messages.length > before.messages.length && !hasRoomForNewMessage(value)) return answer({ outcome: "full" });
  tried.set(nextId, applied);
  // Only a promotion starts another term.
  const promotes = after.current?.term === before.current?.term ? null : (after.current?.terminalId ?? null);
  return { result: applied, write: { value, promotes } };
}

function logFailure(deps: StoreDeps, event: string, docName: string, error: unknown): void {
  deps.logger?.warn(event, { docName, error: error instanceof Error ? error.message : String(error) });
}

/** casUpdateDoc does not export its error class. */
const isConflict = (error: unknown): boolean => error instanceof Error && error.name === "DocCasConflictError";

/** One read and at most one write. Conflicts are not left to casUpdateDoc: only a single try tells which call failed. */
async function tryOnce(deps: StoreDeps, submission: Submission): Promise<Try> {
  const { herdrClient, herdrDispatch } = deps;
  const progress: { wasRead: boolean; decision: Decision | null } = { wasRead: false, decision: null };
  try {
    const result = await casUpdateDoc<unknown, ApplyResult>({
      herdrClient, herdrDispatch, docName: submission.docName, maxAttempts: 1,
      parseDoc: (raw) => raw,
      mutate: (raw) => {
        progress.wasRead = true;
        const decision = decide(deps, submission, raw);
        progress.decision = decision;
        return { nextDoc: decision.write?.value ?? null, shouldWrite: decision.write !== null, result: decision.result };
      },
    });
    return { end: "settled", result };
  } catch (error: unknown) {
    if (!progress.wasRead) return { end: "unread", error };
    const write = progress.decision?.write ?? null;
    if (write === null) throw error;
    return isConflict(error) ? { end: "conflict", error } : { end: "write_failed", error, promotes: write.promotes };
  }
}

async function submit(deps: StoreDeps, projectId: string, event: StoreEvent): Promise<ApplyResult> {
  const submission: Submission = {
    projectId, docName: coordinatorRegistryDocName(projectId), event,
    tried: new Map(), uncertain: false, unsettledPromotion: null,
  };
  let conflicts = 0;
  let retryMs = 0;
  for (;;) {
    const outcome = await tryOnce(deps, submission);
    if (outcome.end === "settled") return outcome.result;
    if (outcome.end === "write_failed") {
      submission.uncertain = true;
      submission.unsettledPromotion ??= outcome.promotes;
    } else if (outcome.end === "conflict") {
      conflicts += 1;
      if (conflicts < MAX_CONFLICTS) continue;
      if (!submission.uncertain) throw new Error(`coordinator registry "${submission.docName}" keeps changing`, { cause: outcome.error });
    } else if (!submission.uncertain) {
      logFailure(deps, "coordinator_registry_unreachable", submission.docName, outcome.error);
      return { outcome: "unreachable" };
    }
    logFailure(deps, "coordinator_registry_write_unsettled", submission.docName, outcome.error);
    // The first read after a failed write comes at once: the sooner it is, the less can have been written on top.
    if (retryMs > 0) await deps.sleep(retryMs);
    retryMs = Math.min(Math.max(retryMs * 2, FIRST_RETRY_MS), MAX_RETRY_MS);
  }
}

async function read(deps: StoreDeps, projectId: string): Promise<RegistryReading> {
  const docName = coordinatorRegistryDocName(projectId);
  try {
    const { value } = await readDocOrNull<unknown>(deps.herdrClient, docName, (raw) => raw);
    return interpret(value, projectId).reading;
  } catch (error: unknown) {
    logFailure(deps, "coordinator_registry_unreachable", docName, error);
    return { state: "unreachable" };
  }
}

export function createCoordinatorRegistryStore(deps: StoreDeps): CoordinatorRegistryStore {
  /** By project: done when the last event handed in so far is, whether it went well or not. */
  const queues = new Map<string, Promise<void>>();
  return {
    read: (projectId) => read(deps, projectId),
    apply: (projectId, event) => {
      const applying = (queues.get(projectId) ?? Promise.resolve()).then(() => submit(deps, projectId, event));
      const leave = (): void => {
        if (queues.get(projectId) === done) queues.delete(projectId);
      };
      const done = applying.then(leave, leave);
      queues.set(projectId, done);
      return applying;
    },
  };
}
