import { LOCAL_MACHINE_CODE, type MachineCode, type ProjectSummary } from "@orca-board/contract";
import { HerdrRpcError } from "./herdr-connection.ts";
import { fakeHcExecResult } from "./herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrExecResult } from "./herdr-types.ts";
import { createNoopLogger } from "./logger.ts";
import type { ProjectResolutionCacheStore } from "./project-resolution-cache.ts";
import { createProjectResolver, type ProjectResolverOptions, type ProjectResolverPort } from "./project-resolver.ts";

// Shared by the tests of "could not find out which project this folder is in".
// Remote git is answered here the way `machine.exec` answers it (exit code + stderr, or an RPC error), so the tests
// do not depend on how the resolver names its internal outcomes.

export const REPO = "/srv/team/widgets";
export const TARGET = "/srv/mirrors/upstream";
export const RETRY_MS = 100;

type GitQuestion = "repo" | "origin" | "outer" | "gitdir";
export type GitAnswer = HerdrExecResult | Error;
export type GitAnswers = (question: GitQuestion, cwd: string) => GitAnswer;
export type StoreEntry = Parameters<ProjectResolutionCacheStore["upsertProjectResolutionCache"]>[0];

interface ReasonLookup extends ProjectResolverPort {
  lookupUnresolvedReason?(machineCode: MachineCode, cwd: string): string | null;
}

/** The short reason, or a sentence no test accepts while the resolver cannot be asked for one. */
export function unresolvedReason(resolver: ProjectResolverPort, machineCode: MachineCode, cwd: string): string | null {
  const lookup: ReasonLookup = resolver;
  return lookup.lookupUnresolvedReason === undefined
    ? "(resolver has no lookupUnresolvedReason)"
    : lookup.lookupUnresolvedReason(machineCode, cwd);
}

export const says = (stdout: string): GitAnswer => fakeHcExecResult({ stdout });
export const fails = (code: number, stderr: string): GitAnswer => fakeHcExecResult({ code, stderr });
export const rpcError = (kind: string): GitAnswer => new HerdrRpcError(-32000, kind, { kind });

export const NOT_A_REPO = fails(128, "fatal: not a git repository (or any of the parent directories): .git\n");
export const NOT_A_REPO_UP_TO_MOUNT = fails(
  128,
  "fatal: not a git repository (or any parent up to mount point /srv)\n" +
    "Stopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).\n",
);
export const NO_ORIGIN = fails(2, "error: No such remote 'origin'\n");
export const NOT_A_GITDIR = fails(128, `fatal: not a gitdir '${TARGET}'\n`);
export const BAD_CONFIG = fails(128, "fatal: bad config line 8 in file .git/config\n");
export const WRONG_OWNER = fails(128, `fatal: detected dubious ownership in repository at '${REPO}'\n`);
export const FOLDER_GONE = rpcError("spawn_failed");
export const TIMED_OUT: GitAnswer = fakeHcExecResult({ code: null, timedOut: true, ms: 5_000 });

export const REMOTE_REPO_PROJECT = { kind: "remote_repo", name: "widgets" };

export const healthy: GitAnswers = (question) =>
  question === "origin" ? says("https://github.com/acme/widgets.git") : says(`${REPO}/.git`);
export const always = (answer: GitAnswer): GitAnswers => () => answer;
/** A readable repository, except that the listed questions get these answers. */
export const repoExcept = (answers: Partial<Record<GitQuestion, GitAnswer>>): GitAnswers => (question, cwd) =>
  answers[question] ?? healthy(question, cwd);

/** `REPO` has a local folder as origin; `target` answers what is asked inside that folder. */
export const originIsFolder = (gitdir: GitAnswer, target: GitAnswers): GitAnswers => (question, cwd) => {
  if (question === "gitdir") return gitdir;
  if (cwd === TARGET) return target(question, cwd);
  return question === "origin" ? says(TARGET) : healthy(question, cwd);
};

export function questionOf(argv: readonly string[]): GitQuestion {
  if (argv.includes("--resolve-git-dir")) return "gitdir";
  if (argv.includes("--is-inside-work-tree")) return "outer";
  return argv.includes("--git-common-dir") ? "repo" : "origin";
}

function makeMemoryStore(seed: readonly StoreEntry[]): {
  readonly store: ProjectResolutionCacheStore;
  readonly saved: () => readonly ProjectSummary[];
} {
  const entries = new Map(seed.map((entry) => [`${entry.machineCode} ${entry.cwd}`, entry]));
  const store: ProjectResolutionCacheStore = {
    listProjectResolutionCache: () => [...entries.values()],
    upsertProjectResolutionCache: (entry) => { entries.set(`${entry.machineCode} ${entry.cwd}`, entry); },
    deleteProjectResolutionCache: (machineCode, cwd) => { entries.delete(`${machineCode} ${cwd}`); },
  };
  return { store, saved: () => [...entries.values()].map((entry) => entry.project) };
}

const live: ProjectResolverPort[] = [];

/** Call after each test: stops the retry timers of every resolver made here. */
export function disposeResolvers(): void {
  while (live.length > 0) live.pop()?.dispose?.();
}

interface SetupOptions {
  readonly known?: StoreEntry;
  readonly overrides?: Partial<ProjectResolverOptions>;
}

interface ResolverUnderTest {
  /** Every git command sent to the remote machine, as argv. */
  readonly sent: ReadonlyArray<readonly string[]>;
  /** Every warning written to the diagnostic log, as JSON. */
  readonly warnings: readonly string[];
  /** Every project the listener was told about. */
  readonly events: readonly ProjectSummary[];
  /** Projects in the store that survives a restart. */
  readonly saved: () => readonly ProjectSummary[];
  /** From now on remote git answers like this. */
  readonly change: (next: GitAnswers) => void;
  readonly remote: (machineConnected?: boolean) => Promise<ProjectSummary>;
  readonly local: () => Promise<ProjectSummary>;
  readonly reason: (machineCode?: MachineCode) => string | null;
}

/** A resolver whose remote machine answers every git question about `REPO` with `initial`. */
export function setupUnresolved(initial: GitAnswers, options: SetupOptions = {}): ResolverUnderTest {
  let answers = initial;
  const sent: Array<readonly string[]> = [];
  const warnings: string[] = [];
  const events: ProjectSummary[] = [];
  const memory = makeMemoryStore(options.known === undefined ? [] : [options.known]);
  const herdrClient: HerdrClientPort = {
    start: () => Promise.resolve(),
    listTerminals: () => Promise.resolve({ terminals: [], hidden_finished: 0, machines: [] }),
    listMachines: () => Promise.resolve([]),
    execOnMachine: (params) => {
      sent.push(params.argv);
      const answer = answers(questionOf(params.argv), params.cwd ?? "");
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    },
    isConnected: () => true,
    close: () => Promise.resolve(),
  };
  const resolver = createProjectResolver({
    herdrClient,
    cacheTtlMs: 300_000,
    remoteExecTimeoutSeconds: 5,
    retryBackoffMs: [RETRY_MS],
    random: () => 1,
    store: memory.store,
    logger: { ...createNoopLogger(), warn: (event, fields) => { warnings.push(JSON.stringify({ event, fields })); } },
    ...options.overrides,
  });
  live.push(resolver);
  resolver.onProjectResolved?.((event) => { events.push(event.project); });
  return {
    sent, warnings, events,
    saved: memory.saved,
    change: (next: GitAnswers) => { answers = next; },
    remote: (machineConnected = true) =>
      resolver.resolveProject({ machineCode: "m2", hcMachineName: "box", cwd: REPO, machineConnected }),
    local: () =>
      resolver.resolveProject({ machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, cwd: REPO, machineConnected: true }),
    reason: (machineCode = "m2") => unresolvedReason(resolver, machineCode, REPO),
  };
}

/** What an earlier run saved for `REPO`. The name differs from what git answers now, so the two can be told apart. */
export function knownEntry(machineCode: MachineCode): StoreEntry {
  return {
    machineCode, cwd: REPO, normalizedRemote: null, updatedAt: "2026-12-20T08:00:00.000Z",
    project: { kind: "local", id: `local:${machineCode}:00112233445566778899aabb`, machineCode, name: "known-before" },
  };
}
