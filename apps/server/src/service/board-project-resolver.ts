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

/** One folder being looked up. */
interface Lookup {
  readonly key: string;
  readonly input: ResolveInput;
  readonly settled: PromiseWithResolvers<undefined>;
  state: "open" | "done" | { readonly error: unknown };
  /** The board has already put a terminal somewhere without this answer, so it must be told. */
  boardWentAhead: boolean;
}

interface MachineLine {
  running: number;
  readonly waiting: Lookup[];
}

/** The resolver plus what shutting down needs: lookups already running start further commands of their own. */
export type BoardProjectResolverPort = ProjectResolverPort & { settled(): Promise<void> };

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

  async resolveProject(input: ResolveInput): Promise<ProjectSummary> {
    const key = machineFolderKey(input);
    if (this.disposed) return this.placeOf(key);
    if (input.machineCode !== LOCAL_MACHINE_CODE && !input.machineConnected) {
      const project = await this.inner.resolveProject(input);
      this.placed.set(key, project);
      return project;
    }
    const lookup = this.lookups.get(key) ?? this.startLookup(key, input);
    // Whatever needs no command is answered within this turn of the event loop.
    await Promise.race([lookup.settled.promise, endOfTurn()]);
    if (typeof lookup.state === "object") throw lookup.state.error;
    if (lookup.state === "open") lookup.boardWentAhead = true;
    return this.placeOf(key);
  }

  private placeOf(key: string): ProjectSummary {
    return this.placed.get(key) ?? RESOLVING_PROJECT_SUMMARY;
  }

  private startLookup(key: string, input: ResolveInput): Lookup {
    const lookup: Lookup = {
      key, input, settled: Promise.withResolvers<undefined>(), state: "open", boardWentAhead: false,
    };
    this.lookups.set(key, lookup);
    if (this.repoFolders.has(key)) {
      this.launch(lookup);
      return lookup;
    }
    const line = this.lines.get(input.machineCode) ?? { running: 0, waiting: [] };
    this.lines.set(input.machineCode, line);
    line.waiting.push(lookup);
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
      if (this.isFolderActive?.(machineCode, cwd) === false) {
        this.finish(next, "done");
        continue;
      }
      line.running += 1;
      this.launch(next, () => {
        line.running -= 1;
        this.advance(line);
      });
    }
  }

  /** A failure goes to the board while it still waits, and to the log after that. */
  private launch(lookup: Lookup, whenOver: () => void = () => undefined): void {
    const run = this.runLookup(lookup).then(whenOver, (error: unknown) => {
      this.finish(lookup, { error });
      if (lookup.boardWentAhead) {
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
    this.finish(lookup, "done");
    const project = this.placeOf(key);
    if (lookup.boardWentAhead && !projectSummaryEquals(before, project)) this.notify({ ...input, project });
  }

  private finish(lookup: Lookup, state: Lookup["state"]): void {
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

  /** Resolves once no lookup is running; after `dispose` no new one starts. */
  async settled(): Promise<void> {
    await Promise.allSettled(this.running);
  }

  /** Lookups still waiting are dropped; what a running one brings back is ignored. */
  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    for (const { waiting } of this.lines.values()) {
      for (const lookup of waiting.splice(0)) this.finish(lookup, "done");
    }
    this.inner.dispose?.();
  }
}

export function createBoardProjectResolver(
  inner: ProjectResolverPort,
  options: BoardProjectResolverOptions,
): BoardProjectResolverPort {
  return new BoardProjectResolver(inner, options);
}
