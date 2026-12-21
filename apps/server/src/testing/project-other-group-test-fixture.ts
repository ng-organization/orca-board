import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import { z } from "zod";
import { bootWithBoardClock } from "../board-browser-test-fixture.ts";
import { API_PREFIX, startServer, type RunningServer, type SessionLocatorPort, type StartServerOptions } from "../index.ts";
import { FakeOtherGroupCore, type CoreMachineState, type CoreTerminalSpec } from "./project-other-group-core-test-fixture.ts";

// Shared setup for the #434 tests: temporary folders and git repositories, a fake herdr-core, backends
// started on one temporary ORCA_HOME, and `/api/agents` read back as "which terminals share a group".

/** Kind of the single catch-all group for terminals whose project cannot be found (#434 criterion 3). */
export const OTHER_KIND = "other";

const EMPTY_SESSION_LOCATOR: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };
const MemberSchema = z.object({ id: z.string() });
// Loose on purpose: only kind, members and (for real projects) id matter to the tests.
const GroupSchema = z.object({
  kind: z.string(),
  id: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
  agents: z.array(MemberSchema).optional(),
  terminals: z.array(MemberSchema).optional(),
});
const AgentsListSchema = z.object({ latestSeq: z.number(), projects: z.array(GroupSchema) });

/** One group of `/api/agents`, reduced to what the tests compare: kind, id, name and member ids (sorted). */
export interface SeenGroup {
  readonly kind: string;
  readonly id: string;
  readonly name: string | null;
  readonly members: readonly string[];
}

export interface SeenAgents {
  readonly latestSeq: number;
  readonly groups: readonly SeenGroup[];
}

/** Makes a git repository at `dir` (no commits needed); `origin` is a made-up remote, or none. */
export function makeRepo(dir: string, origin: string | null): string {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", dir], { stdio: "ignore" });
  if (origin !== null) execFileSync("git", ["-C", dir, "remote", "add", "origin", origin], { stdio: "ignore" });
  return dir;
}

/** Makes a plain folder (not inside any repository, since the temporary root is not). */
export function makeFolder(dir: string): string {
  mkdirSync(dir, { recursive: true });
  return dir;
}

export interface OtherGroupEnv {
  readonly root: string;
  readonly core: FakeOtherGroupCore;
  /** Starts a backend on the shared ORCA_HOME (and `port`, when given; otherwise any free port). */
  readonly boot: (port?: number) => Promise<RunningServer>;
  /** Stops a backend started by `boot`. */
  readonly stop: (server: RunningServer) => Promise<void>;
}

export interface EnvOptions {
  /** Builds folders and repositories under the temporary root and returns the terminals herdr-core holds. */
  readonly layout: (root: string) => readonly CoreTerminalSpec[];
  readonly machines?: Readonly<Record<string, CoreMachineState>>;
  /** Extra `config.toml` text (e.g. short poll intervals). */
  readonly configToml?: string;
  readonly boardDistDir?: string;
  /** More startup options for every backend `boot` starts (e.g. a shorter gh timeout, #553). */
  readonly startOptions?: Omit<StartServerOptions, "config" | "configOptions" | "sessionLocator" | "boardDistDir">;
}

const BASE_TOML = ["[herdr]", "reconnect_initial_ms = 50", "reconnect_max_ms = 200", "machine_poll_interval_ms = 200"].join("\n");

async function cleanupOtherGroupEnv(
  root: string,
  running: ReadonlySet<RunningServer>,
  core: FakeOtherGroupCore | null,
): Promise<unknown[]> {
  const cleanupErrors: unknown[] = [];
  const tryStep = async (step: () => Promise<void>): Promise<void> => {
    try {
      await step();
    } catch (err: unknown) {
      cleanupErrors.push(err);
    }
  };
  try {
    for (const server of running) {
      await tryStep(() => server.stop());
    }
    if (core !== null) {
      await tryStep(() => core.close());
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return cleanupErrors;
}

/** Runs `body` with a fake herdr-core and a temporary root; the home folder of the backend is `<root>/home`. */
export async function withOtherGroupEnv(options: EnvOptions, body: (env: OtherGroupEnv) => Promise<void>): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-other-group-")));
  const running = new Set<RunningServer>();
  let core: FakeOtherGroupCore | null = null;
  let bodyError: { readonly value: unknown } | null = null;
  try {
    makeFolder(join(root, "home"));
    core = await FakeOtherGroupCore.start(options.layout(root), options.machines ?? {});
    const toml = `${BASE_TOML}\n${options.configToml ?? ""}\n`;
    const relay = core.writeRelay(root);
    const boot = async (port?: number): Promise<RunningServer> => {
      const env = {
        ORCA_HOME: join(root, "orca-home"), ORCA_PORT: String(port ?? 0), ORCA_HC_BIN: relay, HC_SESSION: "orca-other-group-test",
        XDG_RUNTIME_DIR: join(root, "xdg-runtime"), XDG_DATA_HOME: join(root, "xdg-data"), XDG_CONFIG_HOME: join(root, "xdg-config"),
      };
      const server = await bootWithBoardClock((now) => startServer({
        configOptions: { env, homeDir: join(root, "home"), readFileText: () => toml },
        sessionLocator: EMPTY_SESSION_LOCATOR,
        ...(options.boardDistDir !== undefined ? { boardDistDir: options.boardDistDir } : {}),
        ...options.startOptions,
        now,
      }), options.startOptions?.now);
      running.add(server);
      return server;
    };
    const stop = async (server: RunningServer): Promise<void> => {
      running.delete(server);
      await server.stop();
    };
    await body({ root, core, boot, stop });
  } catch (err: unknown) {
    bodyError = { value: err };
  }
  const cleanupErrors = await cleanupOtherGroupEnv(root, running, core);
  if (bodyError !== null) {
    throw bodyError.value instanceof Error
      ? bodyError.value
      : new Error("Other-group test body failed.", { cause: bodyError.value });
  }
  if (cleanupErrors.length === 1) {
    const first = cleanupErrors[0];
    throw first instanceof Error ? first : new Error("Other-group test cleanup failed.", { cause: first });
  }
  if (cleanupErrors.length > 1) {
    throw new AggregateError(cleanupErrors, "Failed to clean up other-group test environment.");
  }
}

export function ownerHeaders(server: RunningServer): Record<string, string> {
  return { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${server.ownerToken}` };
}

/** `GET /api/agents` as the owner. */
export async function readAgents(server: RunningServer): Promise<SeenAgents> {
  const res = await fetch(`${server.baseUrl}${API_PREFIX}/agents`, { headers: ownerHeaders(server) });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`/api/agents answered HTTP ${String(res.status)}: ${text.slice(0, 300)}`);
  const out = parseJson(text, AgentsListSchema);
  return {
    latestSeq: out.latestSeq,
    groups: out.projects.map((g) => ({
      kind: g.kind, id: g.id ?? `(${g.kind})`, name: g.name ?? null,
      members: [...(g.agents ?? []).map((a) => a.id), ...(g.terminals ?? []).map((t) => t.id)].sort(),
    })),
  };
}

/** Every group that holds `memberId` (a correct answer has exactly one). */
export function groupsHolding(seen: SeenAgents, memberId: string): readonly SeenGroup[] {
  return seen.groups.filter((g) => g.members.includes(memberId));
}

/** The single group holding `memberId`, or a readable reason why there is not exactly one. */
export function groupOf(seen: SeenAgents, memberId: string): SeenGroup | string {
  const found = groupsHolding(seen, memberId);
  if (found.length === 1 && found[0] !== undefined) return found[0];
  return `${memberId} is in ${String(found.length)} groups`;
}

/** Groups as `kind[member,member]` strings, for readable failure messages. */
export function describeGroups(seen: SeenAgents): readonly string[] {
  return seen.groups.map((g) => `${g.kind}:${g.name ?? "-"}[${g.members.join(",")}]`).sort();
}

/** The members of every non-empty group as sorted lists, sorted; with the group kind when it is `other`. */
export function partitionOf(groups: readonly SeenGroup[]): readonly string[] {
  return groups
    .filter((g) => g.members.length > 0)
    .map((g) => `${g.kind === OTHER_KIND ? "other" : "project"}[${[...g.members].sort().join(",")}]`)
    .sort();
}
