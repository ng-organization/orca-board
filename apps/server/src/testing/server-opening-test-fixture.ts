// Starts the real server on a throwaway ORCA_HOME, over SlowCore and a fake clock, and watches what a page would see.
// The clock only moves when the server has nothing real left to do, so a busy computer never adds pretended time.
import { mkdirSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import {
  CONTRACT_VERSION, CONTRACT_VERSION_HEADER, type AgentSummary, type ProjectGroup, type ProjectSummary, type Segment5BoardEvent,
} from "@orca-board/contract";
import { expect, vi } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { loadRouteParts } from "../api/route-parts.ts";
import type { HerdrMachineView, HerdrTerminal } from "../adapters/herdr-types.ts";
import { startServer, type RunningServer } from "../index.ts";
import { makeTempDir, settle, stopScenes, useFakeClock } from "../service/board-queue-lag-test-fixture.ts";
import { SlowCore, createRemoteAwareLocator } from "./server-opening-core-test-fixture.ts";

/** From start to the first answer. */
const OPEN_LIMIT_MS = 3_000;
const STEP_MS = 100;
const REAL_WORK_TURNS = 20;
const CHILD_RESOURCES = new Set(["ProcessWrap", "PipeWrap"]);

export interface World {
  readonly core: SlowCore;
  readonly root: string;
  /** Working folder to conversation file. */
  readonly files: Map<string, string>;
  /** The fake `tailscale` program; no such program unless a test puts one there. */
  readonly tailscaleBin: string;
  /** Set while the fake `tailscale` keeps its caller waiting: that wait is not work to sit out. */
  tailscaleHolds: boolean;
  readonly childrenBefore: number;
  current: Launch | null;
}

interface Launch { readonly starting: Promise<void>; server: RunningServer | null }

const TAILSCALE_ADDRESS = [100, 64, 0, 7].join(".");

/** macOS only asks for the name while a network interface has a Tailscale address; whether this computer has one must not matter. */
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  networkInterfaces: () => ({
    utun4: [{
      address: TAILSCALE_ADDRESS, family: "IPv4", netmask: "255.255.255.255", cidr: `${TAILSCALE_ADDRESS}/32`,
      mac: "00:00:00:00:00:00", internal: false,
    }],
  }),
}));

/**
 * Each part directory is really loaded once per test file. Under the test runner importing a file again asks another
 * process, a wait the fake clock cannot see; a real Node asks nobody for a file it has already imported.
 */
vi.mock("@orca-board/host-runtime", async (importOriginal) => {
  const real = await importOriginal<typeof import("@orca-board/host-runtime")>();
  const loaded = new Map<string, ReturnType<typeof real.loadPartModules>>();
  return {
    ...real,
    loadPartModules: (dir: string) => {
      const modules = loaded.get(dir) ?? real.loadPartModules(dir);
      loaded.set(dir, modules);
      return modules;
    },
  };
});

const worlds: World[] = [];

const childResources = (): number => process.getActiveResourcesInfo().filter((kind) => CHILD_RESOURCES.has(kind)).length;

export function createWorld(machines: HerdrMachineView[], terminals: HerdrTerminal[]): World {
  useFakeClock();
  const root = makeTempDir();
  mkdirSync(join(root, "local"));
  const world: World = {
    core: new SlowCore(machines, terminals), root, files: new Map(), tailscaleBin: join(root, "tailscale"),
    tailscaleHolds: false, childrenBefore: childResources(), current: null,
  };
  worlds.push(world);
  return world;
}

/** The clock stands still until files, sockets and local programs are done. */
async function finishRealWork(world: World): Promise<void> {
  do {
    for (let turn = 0; turn < REAL_WORK_TURNS; turn += 1) await settle();
  } while (!world.tailscaleHolds && childResources() > world.childrenBefore);
}

async function step(world: World): Promise<void> {
  vi.advanceTimersByTime(STEP_MS);
  world.core.finishDueReads();
  await settle();
}

export async function runFor(world: World, ms: number): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += STEP_MS) await step(world);
  await finishRealWork(world);
}

/** How long until `seen` holds, to the tenth of a second; stops asking after `capMs`. */
export async function timeUntil(world: World, seen: () => boolean, capMs: number): Promise<number> {
  await finishRealWork(world);
  let waitedMs = 0;
  while (!seen() && waitedMs <= capMs) {
    await step(world);
    waitedMs += STEP_MS;
  }
  return waitedMs;
}

function launch(world: World): Launch {
  const env = {
    PATH: process.env["PATH"], HOME: join(world.root, "home"), ORCA_HOME: join(world.root, "orca"), ORCA_PORT: "0",
    ORCA_TAILSCALE_BIN: world.tailscaleBin, HC_SESSION: "server-opening",
    XDG_RUNTIME_DIR: join(world.root, "run"), XDG_DATA_HOME: join(world.root, "data"),
  };
  const launched: { server: RunningServer | null } = { server: null };
  const starting = startServer({
    herdrClient: world.core, sessionLocator: createRemoteAwareLocator(world.core, world.files),
    logger: createNoopLogger(), configOptions: { env }, servicePartsDir: join(world.root, "local"),
  }).then((server) => { launched.server = server; });
  return Object.assign(launched, { starting });
}

/** Starts the server and has it answer once; fails when that takes longer than `limitMs`. */
export async function openServer(world: World, limitMs = OPEN_LIMIT_MS): Promise<RunningServer> {
  // The first import of these files in a test run waits on the test runner, which the fake clock cannot see.
  await loadRouteParts();
  const launched = launch(world);
  world.current = launched;
  const openedAfterMs = await timeUntil(world, () => launched.server !== null, limitMs);
  const pending = openedAfterMs > limitMs
    ? `; pending: ${process.getActiveResourcesInfo().toSorted().join(",")}; child resources before: ${String(world.childrenBefore)}, now: ${String(childResources())}`
    : "";
  expect(openedAfterMs, `milliseconds from start to the first answer${pending}`).toBeLessThanOrEqual(limitMs);
  await launched.starting;
  if (launched.server === null) throw new Error("the server started without a handle");
  expect(await statusFor(launched.server, "/api/agents"), "first answer").toBe(200);
  return launched.server;
}

/** Stops the server the way an upgrade does; what it stored stays for the next one. */
export async function closeServer(world: World): Promise<void> {
  const launched = world.current;
  world.current = null;
  if (launched === null) return;
  world.core.letGo();
  const progress = { stopped: false };
  const stopping = launched.starting.then(() => launched.server?.stop()).finally(() => { progress.stopped = true; });
  while (!progress.stopped) await step(world);
  await stopping;
}

export async function closeWorlds(): Promise<void> {
  for (const world of worlds.splice(0)) await closeServer(world);
  await stopScenes();
}

/** HTTP status of a GET, asked the way a page does; `host` stands in for the Host header. */
export function statusFor(server: RunningServer, path: string, host = `127.0.0.1:${String(server.port)}`): Promise<number> {
  const headers = { host, authorization: `Bearer ${server.ownerToken}`, [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, connection: "close" };
  return new Promise((resolve, reject) => {
    const asked = request({ host: "127.0.0.1", port: server.port, path, setHost: false, headers, agent: false }, (res) => {
      res.resume();
      res.once("end", () => { resolve(res.statusCode ?? 0); });
    });
    asked.once("error", reject);
    asked.end();
  });
}

export const projectsOf = (server: RunningServer): readonly ProjectGroup[] =>
  server.boardService.listAgents({ kind: "owner" }).projects;

export const agentOf = (server: RunningServer, id: string): AgentSummary | undefined =>
  projectsOf(server).flatMap((project) => project.agents).find((agent) => agent.id === id);

/** Where a project's rows sit in the list: the repository's name, or `other` / `resolving`. */
const placeOf = (project: Pick<ProjectSummary, "kind" | "name">): string =>
  project.kind === "remote_repo" ? project.name : project.kind;

/** Every row from top to bottom as `[place, id]`, AIs and plain terminals alike. */
export function rowsOf(server: RunningServer): readonly (readonly [string, string])[] {
  return projectsOf(server).flatMap((project) =>
    [...project.agents, ...(project.terminals ?? [])].map((row) => [placeOf(project), row.id] as const));
}

export interface Watch {
  /** The list after every push, in order. */
  readonly lists: (readonly (readonly [string, string])[])[];
  readonly events: Segment5BoardEvent[];
}

function movedRow(event: Segment5BoardEvent): readonly [string, string] | null {
  if (event.kind === "agent_upserted") return [placeOf(event.project), event.agent.id];
  return event.kind === "terminal_upserted" ? [placeOf(event.project), event.terminal.id] : null;
}

/** Follows the server like an open page: looks at the whole list after every push. */
export function watch(server: RunningServer): Watch {
  const seen: Watch = { lists: [rowsOf(server)], events: [] };
  const collecting = (async () => {
    for await (const event of server.boardService.subscribeEvents(undefined)) {
      seen.events.push(event);
      seen.lists.push(rowsOf(server));
    }
  })();
  collecting.catch((err: unknown) => { throw err; });
  return seen;
}

/** The places a row was in, one after another, both in the list and in what was pushed. */
export function placesOf(seen: Watch, id: string): { readonly listed: string[]; readonly pushed: string[] } {
  const inTurn = (places: (string | undefined)[]): string[] =>
    places.filter((place, index) => place !== places[index - 1]).map((place) => place ?? "missing");
  return {
    listed: inTurn(seen.lists.map((rows) => rows.find((row) => row[1] === id)?.[0])),
    pushed: inTurn(seen.events.flatMap((event) => {
      const row = movedRow(event);
      return row?.[1] === id ? [row[0]] : [];
    })),
  };
}
