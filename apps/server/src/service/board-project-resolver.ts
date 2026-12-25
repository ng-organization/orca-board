import { join } from "node:path";
import { setImmediate as endOfTurn } from "node:timers/promises";
import {
  LOCAL_MACHINE_CODE, OTHER_PROJECT_SUMMARY, RESOLVING_PROJECT_SUMMARY, type MachineCode, type ProjectSummary,
} from "@orca-board/contract";
import type { ServerLogger } from "../adapters/logger.ts";
import {
  PLAIN_FOLDER_ARCHIVE_FILE_NAME, createPlainFolderArchive, machineFolderKey, type PlainFolderArchive,
} from "../adapters/plain-folder-archive.ts";
import { PROJECT_RESOLUTION_CACHE_FILE_NAME, createFileProjectResolutionCacheStore } from "../adapters/project-resolution-cache.ts";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import { projectSummaryEquals } from "./board-helpers.ts";

const LOCAL_LOOKUP_CONCURRENCY = 8;
/** A remote machine runs one command at a time; more would only hold up everything else sent to it. */
const REMOTE_LOOKUP_CONCURRENCY = 1;

type ResolveInput = Parameters<ProjectResolverPort["resolveProject"]>[0];
type ResolvedListener = Parameters<NonNullable<ProjectResolverPort["onProjectResolved"]>>[0];
type ActiveChecker = Parameters<NonNullable<ProjectResolverPort["setRetryActiveChecker"]>>[0];

type LookupState =
  | "open"
  | "cancelled"
  | { readonly kind: "done"; readonly answer: ProjectSummary }
  | { readonly kind: "error"; readonly error: unknown };

/** One folder being looked up. */
interface Lookup {
  readonly key: string;
  readonly input: ResolveInput;
  readonly settled: PromiseWithResolvers<undefined>;
  state: LookupState;
  /** The board has already put a terminal somewhere without this answer, so it must be told. */
  boardWentAhead: boolean;
  /** Someone outside the board needs this folder's answer even if no board terminal sits in it. */
  demanded: boolean;
  /** Callers currently awaiting `settled.promise`; while positive, an error goes to them instead of the log. */
  activeWaiters: number;
}

interface MachineLine {
  running: number;
  readonly waiting: Lookup[];
}

type TimedOutcome<T> =
  | { readonly kind: "resolved"; readonly value: T }
  | { readonly kind: "rejected"; readonly error: unknown }
  | { readonly kind: "timed_out" };

async function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<TimedOutcome<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<TimedOutcome<T>>((resolve) => {
    timer = setTimeout(() => { resolve({ kind: "timed_out" }); }, Math.max(0, timeoutMs));
  });
  const guarded = promise.then<TimedOutcome<T>, TimedOutcome<T>>(
    (value) => ({ kind: "resolved", value }),
    (error: unknown) => ({ kind: "rejected", error }),
  );
  try {
    return await Promise.race([guarded, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** The resolver plus bounded waiting for non-board callers and clean shutdown draining. */
export type BoardProjectResolverPort = ProjectResolverPort & {
  awaitProject(input: ResolveInput, timeoutMs: number): Promise<ProjectSummary>;
  settled(): Promise<void>;
};

export interface BoardProjectResolverOptions {
  readonly stateDir: string;
  readonly logger: ServerLogger;
  readonly now?: () => Date;
}

/**
 * The resolver as the board uses it: never makes the board wait for a git command (#1388). What is
 * known, also from before a restart, is answered at once and checked again beside the board. Anything
 * else is "resolving" until its answer arrives through `onProjectResolved`.
 */
class BoardProjectResolver implements BoardProjectResolverPort {
  private readonly inner: ProjectResolverPort;
  private readonly logger: ServerLogger;
  private readonly plainFolders: PlainFolderArchive;
  /** Folders whose repository `inner` knows: it answers those at once and checks them by itself. */
  private readonly repoFolders: Set<string>;
  /** Where the board has a folder's terminals until something newer is learnt. */
  private readonly placed = new Map<string, ProjectSummary>();
  private readonly lookups = new Map<string, Lookup>();
  private readonly lines = new Map<MachineCode, MachineLine>();
  private readonly listeners = new Set<ResolvedListener>();
  private readonly running = new Set<Promise<void>>();
  private isFolderActive: ActiveChecker = null;
  private disposed = false;

  constructor(inner: ProjectResolverPort, options: BoardProjectResolverOptions) {
    const { stateDir, logger, now = () => new Date() } = options;
    this.inner = inner;
    this.logger = logger;
    this.plainFolders = createPlainFolderArchive(join(stateDir, PLAIN_FOLDER_ARCHIVE_FILE_NAME), logger, () => now().getTime());
    for (const folder of this.plainFolders.list()) this.placed.set(machineFolderKey(folder), OTHER_PROJECT_SUMMARY);
    // `inner` reads this file too and reports what is wrong with it.
    const repoArchive = createFileProjectResolutionCacheStore(
      join(stateDir, PROJECT_RESOLUTION_CACHE_FILE_NAME), { warn: () => undefined }, { now: () => now().getTime() },
    );
    this.repoFolders = new Set(repoArchive.listProjectResolutionCache().map(machineFolderKey));
    inner.onProjectResolved?.((event) => {
      this.learn(event, event.project);
      this.notify(event);
    });
  }

  private isDisposed(): boolean {
    return this.disposed;
  }

  async resolveProject(input: ResolveInput): Promise<ProjectSummary> {
    const key = machineFolderKey(input);
    if (this.isDisposed()) return this.placeOf(key);
    if (input.machineCode !== LOCAL_MACHINE_CODE && !input.machineConnected) {
      const project = await this.inner.resolveProject(input);
      this.placed.set(key, project);
      return project;
    }
    const lookup = this.lookups.get(key) ?? this.startLookup(key, input, false);
    lookup.activeWaiters += 1;
    try {
      // Whatever needs no command is answered within this turn of the event loop.
      await Promise.race([lookup.settled.promise, endOfTurn()]);
    } finally {
      lookup.activeWaiters -= 1;
    }
    if (typeof lookup.state === "object" && lookup.state.kind === "error") throw lookup.state.error;
    if (lookup.state === "open") lookup.boardWentAhead = true;
    return this.placeOf(key);
  }

  async awaitProject(input: ResolveInput, timeoutMs: number): Promise<ProjectSummary> {
    const key = machineFolderKey(input);
    if (this.isDisposed()) return RESOLVING_PROJECT_SUMMARY;
    if (input.machineCode !== LOCAL_MACHINE_CODE && !input.machineConnected) {
      return this.awaitOfflineProject(key, input, timeoutMs);
    }
    const existing = this.lookups.get(key);
    const lookup = existing !== undefined ? this.demandLookup(existing) : this.startLookup(key, input, true);
    lookup.activeWaiters += 1;
    let outcome: TimedOutcome<undefined>;
    try {
      outcome = await raceWithTimeout(lookup.settled.promise, timeoutMs);
    } finally {
      lookup.activeWaiters -= 1;
    }
    if (outcome.kind === "timed_out" || this.isDisposed()) return RESOLVING_PROJECT_SUMMARY;
    if (typeof lookup.state === "object" && lookup.state.kind === "error") throw lookup.state.error;
    return typeof lookup.state === "object" ? lookup.state.answer : RESOLVING_PROJECT_SUMMARY;
  }

  private async awaitOfflineProject(key: string, input: ResolveInput, timeoutMs: number): Promise<ProjectSummary> {
    const outcome = await raceWithTimeout(this.inner.resolveProject(input), timeoutMs);
    if (outcome.kind === "rejected") throw outcome.error;
    if (outcome.kind === "timed_out" || this.isDisposed()) return RESOLVING_PROJECT_SUMMARY;
    this.placed.set(key, outcome.value);
    return outcome.value;
  }

  private placeOf(key: string): ProjectSummary {
    return this.placed.get(key) ?? RESOLVING_PROJECT_SUMMARY;
  }

  private enqueue(line: MachineLine, lookup: Lookup): void {
    if (!lookup.demanded) {
      line.waiting.push(lookup);
      return;
    }
    const firstPassive = line.waiting.findIndex((item) => !item.demanded);
    if (firstPassive < 0) line.waiting.push(lookup);
    else line.waiting.splice(firstPassive, 0, lookup);
  }

  private demandLookup(lookup: Lookup): Lookup {
    if (lookup.demanded) return lookup;
    lookup.demanded = true;
    const line = this.lines.get(lookup.input.machineCode);
    const idx = line?.waiting.indexOf(lookup) ?? -1;
    if (line !== undefined && idx >= 0) {
      line.waiting.splice(idx, 1);
      this.enqueue(line, lookup);
    }
    return lookup;
  }

  private startLookup(key: string, input: ResolveInput, demanded: boolean): Lookup {
    const lookup: Lookup = {
      key, input, settled: Promise.withResolvers<undefined>(), state: "open",
      boardWentAhead: false, demanded, activeWaiters: 0,
    };
    this.lookups.set(key, lookup);
    if (this.repoFolders.has(key)) {
      this.launch(lookup);
      return lookup;
    }
    const line = this.lines.get(input.machineCode) ?? { running: 0, waiting: [] };
    this.lines.set(input.machineCode, line);
    this.enqueue(line, lookup);
    this.advance(line);
    return lookup;
  }

  /** Every machine has a line of its own, so one that does not answer holds up only itself. */
  private advance(line: MachineLine): void {
    for (let next = line.waiting[0]; next !== undefined; next = line.waiting[0]) {
      const { machineCode, cwd } = next.input;
      const limit = machineCode === LOCAL_MACHINE_CODE ? LOCAL_LOOKUP_CONCURRENCY : REMOTE_LOOKUP_CONCURRENCY;
      if (line.running >= limit) return;
      line.waiting.shift();
      if (!next.demanded && this.isFolderActive?.(machineCode, cwd) === false) {
        this.finish(next, "cancelled");
        continue;
      }
      line.running += 1;
      this.launch(next, () => {
        line.running -= 1;
        this.advance(line);
      });
    }
  }

  /** A failure goes to a waiting caller while one listens, and to the log once the board or caller moved on. */
  private launch(lookup: Lookup, whenOver: () => void = () => undefined): void {
    const run = this.runLookup(lookup).then(whenOver, (error: unknown) => {
      const hadWaiter = lookup.activeWaiters > 0;
      this.finish(lookup, { kind: "error", error });
      if (lookup.boardWentAhead || !hadWaiter) {
        this.logger.warn("board_project_lookup_failed", {
          machineCode: lookup.input.machineCode, reason: error instanceof Error ? error.name : "lookup_error",
        });
      }
      whenOver();
    }).finally(() => { this.running.delete(run); });
    this.running.add(run);
  }

  private async runLookup(lookup: Lookup): Promise<void> {
    const { key, input } = lookup;
    const before = this.placeOf(key);
    const answer = await this.inner.resolveProject(input);
    if (!this.disposed) this.learn(input, answer);
    this.finish(lookup, { kind: "done", answer });
    const project = this.placeOf(key);
    if (lookup.boardWentAhead && !projectSummaryEquals(before, project)) this.notify({ ...input, project });
  }

  private finish(lookup: Lookup, state: LookupState): void {
    lookup.state = state;
    this.lookups.delete(lookup.key);
    lookup.settled.resolve(undefined);
  }

  private learn(folder: Pick<ResolveInput, "machineCode" | "cwd">, project: ProjectSummary): void {
    const key = machineFolderKey(folder);
    // "Resolving" is no answer; a folder known to be outside any repository stays where it is.
    if (project.kind === "resolving" && this.plainFolders.has(folder)) return;
    this.placed.set(key, project);
    // Nor is "other" when git could not be made to answer: the folder may well be a repository.
    if (project.kind === "resolving" || (project.kind === "other" && this.lookupUnresolvedReason(folder.machineCode, folder.cwd) !== null)) return;
    if (project.kind === "other") {
      this.repoFolders.delete(key);
      this.plainFolders.add(folder);
    } else {
      this.repoFolders.add(key);
      this.plainFolders.remove(folder);
    }
  }

  private notify(event: Parameters<ResolvedListener>[0]): void {
    const { machineCode, cwd, project } = event;
    for (const listener of this.listeners) listener({ machineCode, cwd, project });
  }

  lookupRemoteRepo(projectId: Parameters<ProjectResolverPort["lookupRemoteRepo"]>[0]): Promise<string | null> {
    return this.inner.lookupRemoteRepo(projectId);
  }

  lookupUnresolvedReason(machineCode: MachineCode, cwd: string): string | null {
    return this.inner.lookupUnresolvedReason?.(machineCode, cwd) ?? null;
  }

  clearCache(): void {
    this.inner.clearCache();
    this.placed.clear();
    this.repoFolders.clear();
  }

  onProjectResolved(listener: ResolvedListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  setRetryActiveChecker(checker: ActiveChecker): void {
    this.isFolderActive = checker;
    this.inner.setRetryActiveChecker?.(checker);
  }

  pruneInactiveRetries(): void { this.inner.pruneInactiveRetries?.(); }
  cancelRetry(machineCode: MachineCode, cwd: string): void { this.inner.cancelRetry?.(machineCode, cwd); }
  cancelRetriesForMachine(machineCode: MachineCode): void { this.inner.cancelRetriesForMachine?.(machineCode); }

  /** Resolves once no lookup is running (including inner background checks); after `dispose` no new one starts. */
  async settled(): Promise<void> {
    await Promise.allSettled(this.running);
    await this.inner.settled?.();
  }

  /** Lookups still waiting are dropped; what a running one brings back is ignored. */
  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    for (const { waiting } of this.lines.values()) {
      for (const lookup of waiting.splice(0)) this.finish(lookup, "cancelled");
    }
    this.inner.dispose?.();
  }
}

function hasAwaitProject(
  resolver: Pick<ProjectResolverPort, "resolveProject">,
): resolver is Pick<BoardProjectResolverPort, "resolveProject" | "awaitProject"> {
  return "awaitProject" in resolver && typeof resolver.awaitProject === "function";
}

/** Waits up to `timeoutMs` for a definitive project answer, whether `resolver` is board-wrapped or plain. */
export async function awaitProjectResolution(
  resolver: Pick<ProjectResolverPort, "resolveProject">,
  input: ResolveInput,
  timeoutMs: number,
): Promise<ProjectSummary> {
  if (hasAwaitProject(resolver)) return resolver.awaitProject(input, timeoutMs);
  const outcome = await raceWithTimeout(resolver.resolveProject(input), timeoutMs);
  if (outcome.kind === "rejected") throw outcome.error;
  return outcome.kind === "timed_out" ? RESOLVING_PROJECT_SUMMARY : outcome.value;
}

export function createBoardProjectResolver(
  inner: ProjectResolverPort,
  options: BoardProjectResolverOptions,
): BoardProjectResolverPort {
  return new BoardProjectResolver(inner, options);
}
