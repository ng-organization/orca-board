import { isDeepStrictEqual } from "node:util";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import type { HerdrDocSetParams, HerdrDocSetResult } from "../../adapters/herdr-cross-machine-types.ts";
import type { HerdrDispatchPort } from "../../adapters/herdr-dispatch.ts";
import { HerdrRpcError } from "../../adapters/herdr-rpc-protocol.ts";
import type { HerdrClientPort } from "../../adapters/herdr-types.ts";
import { FakeWorkGroupCore, type DocEntry } from "../../testing/work-groups-805-core-test-fixture.ts";
import {
  candidateOf, CoordinatorWorld, emptyRegistry, loadCoordinatorModules, replaceRequest, startRequest,
  type AdvanceResult, type CoordinatorRegistry, type ReplacementAction, type ReplacementEvent,
} from "./replacement-machine-test-fixture.ts";

/*
 * Contract of the two modules under test.
 *
 * ./coordinator-registry-doc.ts    coordinatorRegistryDocName, parseStoredRegistry: pure and synchronous
 * ./coordinator-registry-store.ts  createCoordinatorRegistryStore(deps) => { read, apply }
 *
 * The stored value is one JSON object: { format, registry, ...whatever else the store needs }.
 * - `format` is a whole number from 1 up. `registry` is a CoordinatorRegistry and nothing is moved out of it: its
 *   `projectId` is the full project id that has to match. How a write is recognized later is up to the store.
 * - The format in use is always the number of production upgrades + 1, so it is 1 today.
 *
 * The store:
 * - `apply` handles the events of one project one at a time, in the order of the calls. Other projects do not wait.
 * - It resolves only when the outcome is certain, and `actions` are those of the write that took place, unchanged.
 *   While the outcome of a write is unknown it keeps reading, with `sleep` between two reads, for as long as it takes.
 * - `reread_registry` never comes out of it: rereading is its own work, and so is feeding promotion_unsettled.
 * - An event that changes nothing in the registry is not written. Its actions still count.
 * - It rejects only for what no outcome below describes, such as version conflicts without end.
 *
 * Room to leave below 1 MiB (UTF-8 bytes of the JSON): a note and a confirmation of LARGE_BODY_BYTES each, and the
 * note is in the registry twice from the promotion until the replacement has finished.
 */

type Json = NonNullable<CoordinatorRegistry["lastHandoff"]>["body"];
export type StoreEvent = Exclude<ReplacementEvent, { readonly type: "promotion_unsettled" }>;

type Unusable =
  | { readonly state: "damaged" }
  /** Written by a newer program. This comes first: nothing else about such a document can be judged. */
  | { readonly state: "too_new"; readonly format: number };
type StoredRegistry = Unusable | { readonly state: "found"; readonly registry: CoordinatorRegistry };
export type RegistryReading =
  | StoredRegistry
  | { readonly state: "none" }
  | { readonly state: "unreachable" }
  | { readonly state: "project_mismatch" };

export type ApplyResult =
  | {
    readonly outcome: "applied";
    readonly actions: readonly ReplacementAction[];
    readonly refused: AdvanceResult["refused"];
    /** The store fed promotion_unsettled: every action of this project that has not run yet is to be dropped. */
    readonly dropEarlierActions: boolean;
  }
  /** A new message was turned away because the document is nearly full. */
  | { readonly outcome: "full" }
  /** The registry could not be read, so nothing was decided and nothing was written. */
  | { readonly outcome: "unreachable" | "damaged" | "too_new" | "project_mismatch" };

/** `upgrades[n]` turns the registry of format n + 1 into that of format n + 2 by filling in what it lacks. */
type Upgrade = (registry: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>;

interface StoreDeps {
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  /** Epoch milliseconds. */
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  /** Another value on every call, in every process. */
  readonly randomId: () => string;
}
export interface CoordinatorRegistryStore {
  readonly read: (projectId: string) => Promise<RegistryReading>;
  readonly apply: (projectId: string, event: StoreEvent) => Promise<ApplyResult>;
}
interface StoreModules {
  /** At most 32 characters: a fixed prefix and a short hash of the project id. */
  readonly coordinatorRegistryDocName: (projectId: string) => string;
  /** The production list of upgrades is what the store passes. */
  readonly parseStoredRegistry: (raw: unknown, upgrades: readonly Upgrade[]) => StoredRegistry;
  readonly createCoordinatorRegistryStore: (deps: StoreDeps) => CoordinatorRegistryStore;
}

const EXPORTS = ["coordinatorRegistryDocName", "parseStoredRegistry", "createCoordinatorRegistryStore"] as const;
function isStoreModules(loaded: object): loaded is StoreModules {
  return EXPORTS.every((name) => typeof Reflect.get(loaded, name) === "function");
}
export async function loadStoreModules(): Promise<StoreModules> {
  const docModule: unknown = await import("./coordinator-registry-doc.ts");
  const storeModule: unknown = await import("./coordinator-registry-store.ts");
  const loaded: object = Object.assign({}, docModule, storeModule);
  if (!isStoreModules(loaded)) throw new Error(`expected ${EXPORTS.join(", ")} to be exported`);
  return loaded;
}

export const PROJECT = emptyRegistry().projectId;
export const OTHER_PROJECT = "local:m1:fedcba9876543210";
/** The coordinator of every project set up by `openRig`. */
export const HOLDER = candidateOf("r0");
export const MIB = 1_048_576;
/** Real notes written by coordinators so far are 14 to 52 KB. */
const LARGE_BODY_BYTES = 65_536;

function forStore(event: ReplacementEvent): StoreEvent {
  if (event.type === "promotion_unsettled") throw new Error("the store feeds promotion_unsettled itself");
  return event;
}
export const askToReplace = (replacementId: string): StoreEvent => forStore(replaceRequest(replacementId));
export const askToStart = (replacementId: string): StoreEvent => forStore(startRequest(replacementId));
export const message = (id: string, text = `text of ${id}`): StoreEvent => ({ type: "message_received", id, text });
export const actionTypes = (actions: readonly ReplacementAction[]): readonly string[] => actions.map(({ type }) => type);

/** One turn of the event loop: everything that waits for nothing but promises has run by then. */
export const nextTurn = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

/**
 * What becomes of one write. "never_lands" and "lands_then_fails" report a timeout. "lands_late" reports one too, and
 * lands just before the next write arrives. The last two kill the backend: the call never returns.
 */
type WriteOutcome = "answers" | "never_lands" | "lands_then_fails" | "lands_late" | "dies_before" | "dies_after";
interface WritePlan {
  readonly outcome: WriteOutcome;
  /** Runs while the write is on its way, before it lands: another writer, or a gate that holds it. */
  readonly meanwhile?: () => Promise<unknown>;
}

const SPIN_LIMIT = 500;
const never = <T>(): Promise<T> => new Promise<T>(() => undefined);
const copy = (value: unknown): unknown => parseJson(JSON.stringify(value), z.unknown());

/** The documents of the fake herdr-core, over a connection that can fail. */
class FlakyDocs {
  readonly client: HerdrClientPort;
  readonly dispatch: HerdrDispatchPort;
  /** Document names, one entry per call. */
  readonly reads: string[] = [];
  readonly writes: string[] = [];
  /** UTF-8 size of every value offered, refused ones included. */
  readonly writeBytes: number[] = [];
  /** How many more reads of a document fail, by name. */
  readonly failingReads = new Map<string, number>();
  /** Every write with this text in it is answered with a version conflict, as if others always got there first. */
  conflictingText: string | null = null;
  dead = false;
  private readonly core = new FakeWorkGroupCore("/work");
  private readonly plans: WritePlan[] = [];
  private late: (() => Promise<unknown>) | null = null;
  private callsThisTurn = 0;

  constructor() {
    this.client = { ...this.core.client, getDoc: ({ name }) => this.getDoc(name) };
    this.dispatch = { ...this.core.dispatch, setDoc: (params) => this.setDoc(params) };
  }

  /** For the next writes, one each, whatever document they go to. */
  plan(...plans: readonly WritePlan[]): void {
    this.plans.push(...plans);
  }
  stored(name: string): DocEntry {
    return this.core.readDoc(name);
  }
  names(): readonly string[] {
    return [...this.core.docs.keys()];
  }
  /** Puts a value there the way another program would. */
  plant(name: string, value: unknown): void {
    this.core.writeDocDirect(name, copy(value));
  }

  private async getDoc(name: string): Promise<DocEntry> {
    this.reads.push(name);
    await this.stopSpinning();
    const failing = this.failingReads.get(name) ?? 0;
    if (failing > 0) {
      this.failingReads.set(name, failing - 1);
      throw new Error("herdr RPC timeout after 5000ms on hub:doc.get");
    }
    const { value, version } = this.stored(name);
    return { value: copy(value), version };
  }

  private async setDoc(params: HerdrDocSetParams): Promise<HerdrDocSetResult> {
    this.writes.push(params.name);
    await this.stopSpinning();
    const json = JSON.stringify(params.value);
    const bytes = Buffer.byteLength(json);
    this.writeBytes.push(bytes);
    const { outcome, meanwhile } = this.plans.shift() ?? { outcome: "answers" };
    await meanwhile?.();
    const { late } = this;
    this.late = null;
    // Refused like any other write when the version has moved on by now; nobody is left to be told.
    if (late !== null) await Promise.allSettled([late()]);
    if (this.conflictingText !== null && json.includes(this.conflictingText)) throw new HerdrRpcError(-32000, "conflict", { kind: "conflict" });
    if (bytes > MIB) throw new HerdrRpcError(-32000, "document exceeds 1 MiB", { kind: "invalid" });
    const land = (): Promise<HerdrDocSetResult> => {
      if (this.core.dispatch.setDoc === undefined) throw new Error("fake core has no doc.set");
      return this.core.dispatch.setDoc({ ...params, value: copy(params.value) });
    };
    if (outcome === "answers") return land();
    if (outcome === "lands_late") this.late = land;
    if (outcome === "lands_then_fails" || outcome === "dies_after") await land();
    if (outcome === "dies_before" || outcome === "dies_after") {
      this.dead = true;
      return never();
    }
    throw new Error("herdr RPC timeout after 5000ms on dispatch:doc.set");
  }

  /** A store that tries again without sleeping would hang the test run; here it only hangs its own call. */
  private async stopSpinning(): Promise<void> {
    if (this.callsThisTurn === 0) setImmediate(() => { this.callsThisTurn = 0; });
    this.callsThisTurn += 1;
    if (this.callsThisTurn > SPIN_LIMIT) await never();
  }
}

/** Time stands still until `wakeNext`. */
class FakeClock {
  now = 1_766_000_000_000;
  private sleepers: { readonly at: number; readonly wake: () => void }[] = [];
  readonly sleep = (ms: number): Promise<void> => new Promise((wake) => { this.sleepers.push({ at: this.now + ms, wake }); });

  /** Moves on to the moment the next sleeper is due. False when nobody sleeps. */
  wakeNext(): boolean {
    if (this.sleepers.length === 0) return false;
    this.now = Math.max(this.now, Math.min(...this.sleepers.map(({ at }) => at)));
    const due = this.sleepers.filter(({ at }) => at <= this.now);
    this.sleepers = this.sleepers.filter(({ at }) => at > this.now);
    for (const { wake } of due) wake();
    return true;
  }
}

export interface Step {
  readonly event: StoreEvent;
  readonly now: number;
  /** What the machine alone answered. */
  readonly result: AdvanceResult;
}
/** Plays a scene with the machine alone and writes down every event it was fed. */
export async function recordSteps(registry: CoordinatorRegistry, play: (world: CoordinatorWorld) => void): Promise<readonly Step[]> {
  const modules = await loadCoordinatorModules();
  const steps: Step[] = [];
  const world = new CoordinatorWorld({
    ...modules,
    advanceReplacement: (before, event, now) => {
      const result = modules.advanceReplacement(before, event, now);
      steps.push({ event: forStore(event), now, result });
      return result;
    },
  }, registry);
  play(world);
  return steps;
}

const MAX_ROUNDS = 200;

/** One fake herdr-core, one clock, and stores on top of them, each like a backend process of its own. */
export class Rig {
  readonly docs = new FlakyDocs();
  readonly clock = new FakeClock();
  readonly store: CoordinatorRegistryStore;
  readonly modules: StoreModules;
  private ids = 0;

  constructor(modules: StoreModules) {
    this.modules = modules;
    this.store = this.open();
  }

  /** Another backend process on the same herdr-core. */
  open(): CoordinatorRegistryStore {
    return this.modules.createCoordinatorRegistryStore({
      herdrClient: this.docs.client,
      herdrDispatch: this.docs.dispatch,
      now: () => this.clock.now,
      sleep: this.clock.sleep,
      randomId: () => `random-${String((this.ids += 1))}`,
    });
  }

  docName(projectId = PROJECT): string {
    return this.modules.coordinatorRegistryDocName(projectId);
  }

  /** Lets time pass until `work` is done, and returns what it came to. */
  async settle<T>(work: Promise<T>): Promise<T> {
    const progress = { settled: false };
    const mark = (): void => { progress.settled = true; };
    void work.then(mark, mark);
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      await nextTurn();
      if (progress.settled) return work;
      this.clock.wakeNext();
    }
    throw new Error("the store never came to an end");
  }

  apply(event: StoreEvent, store = this.store, projectId = PROJECT): Promise<ApplyResult> {
    return this.settle(store.apply(projectId, event));
  }

  /** Like `apply`, for an event that has to go through. */
  async actionsOf(event: StoreEvent, store = this.store, projectId = PROJECT): Promise<readonly ReplacementAction[]> {
    const result = await this.apply(event, store, projectId);
    if (result.outcome !== "applied") throw new Error(`${event.type} came to ${result.outcome}`);
    return result.actions;
  }

  async registry(projectId = PROJECT): Promise<CoordinatorRegistry> {
    const reading = await this.open().read(projectId);
    if (reading.state !== "found") throw new Error(`the registry of ${projectId} reads as ${reading.state}`);
    return reading.registry;
  }

  async replay(steps: readonly Step[]): Promise<readonly (readonly ReplacementAction[])[]> {
    const issued: (readonly ReplacementAction[])[] = [];
    for (const { event, now } of steps) {
      this.clock.now = now;
      issued.push(await this.actionsOf(event));
    }
    return issued;
  }

  /** Changes the stored registry behind the store's back and leaves the rest of the document alone. */
  editStored(edit: (registry: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>): void {
    const { registry, ...rest } = this.storedObject();
    this.docs.plant(this.docName(), { ...rest, registry: edit(z.record(z.string(), z.unknown()).parse(registry)) });
  }
  storedObject(projectId = PROJECT): Readonly<Record<string, unknown>> {
    return z.record(z.string(), z.unknown()).parse(this.docs.stored(this.docName(projectId)).value);
  }

  /** Counts writes and compares the document, from now on. */
  watch(projectId = PROJECT): { readonly attempts: () => number; readonly landed: () => number; readonly untouched: () => boolean } {
    const [attempts, before] = [this.docs.writes.length, this.docs.stored(this.docName(projectId))];
    const after = (): DocEntry => this.docs.stored(this.docName(projectId));
    return {
      attempts: () => this.docs.writes.length - attempts,
      landed: () => after().version - before.version,
      untouched: () => isDeepStrictEqual(after(), before),
    };
  }
}

/** No registry anywhere yet. */
export async function openEmptyRig(): Promise<Rig> {
  return new Rig(await loadStoreModules());
}
/** Both projects have a first coordinator, HOLDER, started through the store, idle and with nothing left to do. */
export async function openRig(): Promise<Rig> {
  const rig = await openEmptyRig();
  for (const projectId of [PROJECT, OTHER_PROJECT]) {
    const steps = await recordSteps({ ...emptyRegistry(), projectId }, (world) => {
      world.feed(askToStart("r0"));
      world.settle();
    });
    for (const { event } of steps) await rig.actionsOf(event, rig.store, projectId);
  }
  return rig;
}

/** A body of LARGE_BODY_BYTES, as notes and confirmations are opaque here. */
export function largeBody(label: string): Json {
  return { label, text: "x".repeat(LARGE_BODY_BYTES - 100) };
}
