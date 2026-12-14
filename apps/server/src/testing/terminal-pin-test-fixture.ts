import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentIdSchema, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, LOCAL_MACHINE_CODE, RemoteRepoProjectIdSchema, parseJson,
} from "@orca-board/contract";
import { expect, vi } from "vitest";
import { z } from "zod";
import { BoardEventLog } from "../board-seen-label-test-fixture.ts";
import { API_PREFIX, startServer, type RunningServer, type SessionLocatorPort } from "../index.ts";
import { FakeNameCore } from "./board-rename-core-test-fixture.ts";

// Harness for the pin tests (#563): the real backend against FakeNameCore, driven only over HTTP the way the board
// and other clients meet it. Everything is read from outside: what `POST /terminals/{terminalId}/pin` answers,
// the labels herdr-core holds, and the entries `/api/agents` and `/api/events` carry.
//
// What herdr-core holds (all in one plain folder):
// - `t1` Claude Code on this computer (board id m1:t1), `t2` a bare shell (plain terminal m1:t2),
//   `t3` another Claude Code (m1:t3, never pinned through the API);
// - `box2/t1` Claude Code on the remote machine box2 (board id m2:t1).

export const PIN_LABEL = "orca.pinned";
export const AI = "m1:t1";
export const SHELL = "m1:t2";
export const OTHER_AI = "m1:t3";
export const REMOTE_AI = "m2:t1";
export const REMOTE_MACHINE = "box2";

/** herdr-core's address of each board id above. */
export const ADDRESS_OF: Readonly<Record<string, string>> = { [AI]: "t1", [SHELL]: "t2", [OTHER_AI]: "t3", [REMOTE_AI]: "box2/t1" };

const NO_SESSION: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };
const QUICK_RECONNECT = "[herdr]\nreconnect_initial_ms = 50\nreconnect_max_ms = 200\nmachine_poll_interval_ms = 200\n";
const WAIT = { timeout: 3_000, interval: 25 } as const;
const IsoSchema = z.iso.datetime({ offset: true });

export interface PinEnv {
  readonly core: FakeNameCore;
  /** Starts a backend whose data folder (ORCA_HOME) is named `home`; the same name means the same data as before. */
  readonly boot: (home?: string) => Promise<RunningServer>;
  readonly stop: (server: RunningServer) => Promise<void>;
}

export interface PinEnvOptions {
  /** Labels each herdr-core address carries before any backend starts. */
  readonly labels?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

/** Runs `body` against a fresh FakeNameCore holding the terminals above; all backends share one temporary root. */
export async function withPinEnv(options: PinEnvOptions, body: (env: PinEnv) => Promise<void>): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-pin-563-")));
  const work = join(root, "work");
  mkdirSync(work);
  const initial = options.labels ?? {};
  const core = await FakeNameCore.start([
    { address: "t1", name: "t1", cwd: work, labels: initial["t1"] ?? {} },
    { address: "t2", name: "t2", cwd: work, labels: initial["t2"] ?? {}, program: "shell" },
    { address: "t3", name: "t3", cwd: work, labels: initial["t3"] ?? {} },
    { address: "box2/t1", name: "t1", cwd: work, labels: initial["box2/t1"] ?? {} },
  ], [REMOTE_MACHINE]);
  const live = new Set<RunningServer>();
  try {
    const hcBin = core.relayIn(root);
    const boot = async (home = "orca-home"): Promise<RunningServer> => {
      const env = {
        ORCA_HOME: join(root, home), ORCA_PORT: "0", ORCA_HC_BIN: hcBin, HC_SESSION: "orca-pin-563-test",
        XDG_RUNTIME_DIR: join(root, "xdg-run"), XDG_DATA_HOME: join(root, "xdg-data"), XDG_CONFIG_HOME: join(root, "xdg-config"),
      };
      const server = await startServer({
        sessionLocator: NO_SESSION,
        configOptions: { env, homeDir: root, readFileText: () => QUICK_RECONNECT },
      });
      live.add(server);
      return server;
    };
    const stop = async (server: RunningServer): Promise<void> => { live.delete(server); await server.stop(); };
    await body({ core, boot, stop });
  } finally {
    for (const server of live) await server.stop();
    await core.close();
    rmSync(root, { recursive: true, force: true });
  }
}

export interface Reply { readonly status: number; readonly body: unknown }

/** `POST /api/terminals/{terminalId}/pin` with `{ pinned }`, as the owner unless another bearer token is given. */
export async function pin(server: RunningServer, terminalId: string, pinned: boolean, token = server.ownerToken): Promise<Reply> {
  const res = await fetch(`${server.baseUrl}${API_PREFIX}/terminals/${encodeURIComponent(terminalId)}/pin`, {
    method: "POST",
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ pinned }),
  });
  const text = await res.text();
  return { status: res.status, body: text.length === 0 ? null : parseJson(text, z.unknown()) };
}

/** The error `code` of a failed reply (null when the body has none). */
export function errorCode(reply: Reply): string | null {
  const parsed = z.object({ code: z.string() }).safeParse(reply.body);
  return parsed.success ? parsed.data.code : null;
}

/** Bearer tokens of the two non-owner identities: an AI role and a standalone AI. */
export function nonOwnerTokens(server: RunningServer): readonly { readonly who: string; readonly token: string }[] {
  const role = server.authService.issueCredential({
    kind: "role", role: "liaison", machineCode: LOCAL_MACHINE_CODE,
    projectId: RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567"), workGroupId: null, issueNumber: null,
  }).token;
  const standalone = server.authService.issueCredential({
    kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId: AgentIdSchema.parse(AI),
  }).token;
  return [{ who: "AI role credential", token: role }, { who: "standalone agent credential", token: standalone }];
}

/**
 * A successful pin reply: HTTP 200 and exactly `{ terminalId, pinnedAt }`. Returns the millisecond `pinnedAt` names
 * (an ISO time), or null when it is null.
 */
export function pinnedMsIn(reply: Reply, terminalId: string): number | null {
  expect(reply.status, `pin endpoint should succeed: ${JSON.stringify(reply)}`).toBe(200);
  const body = z.strictObject({ terminalId: z.unknown(), pinnedAt: z.unknown() }).safeParse(reply.body);
  expect(body.success, `reply must be exactly { terminalId, pinnedAt }: ${JSON.stringify(reply.body)}`).toBe(true);
  if (!body.success) return null;
  expect(body.data.terminalId, "returned terminalId must match the requested terminal").toBe(terminalId);
  if (body.data.pinnedAt === null) return null;
  const iso = IsoSchema.safeParse(body.data.pinnedAt);
  expect(iso.success, `pinnedAt must be an ISO timestamp or null: ${JSON.stringify(body.data.pinnedAt)}`).toBe(true);
  return iso.success ? Date.parse(iso.data) : null;
}

/** The millisecond timestamp `orca.pinned` holds on `address` in herdr-core; null when the label is gone or empty. */
export function labelMs(core: FakeNameCore, address: string): number | null {
  const value = core.labelsOf(address)[PIN_LABEL];
  if (value === undefined || value === "") return null;
  expect(value, `${address} ${PIN_LABEL} must be a decimal millisecond timestamp`).toMatch(/^\d+$/u);
  return Number(value);
}

type Entry = Readonly<Record<string, unknown>>;
const EntrySchema = z.looseObject({ id: z.string() });
const GroupSchema = z.looseObject({ agents: z.array(EntrySchema), terminals: z.array(EntrySchema).optional() });
const ListingSchema = z.looseObject({ projects: z.array(GroupSchema) });

function entriesOfGroups(groups: readonly z.infer<typeof GroupSchema>[]): Entry[] {
  return groups.flatMap((group) => [...group.agents, ...(group.terminals ?? [])]);
}

/** Every AI and plain terminal `GET /api/agents` lists for the owner, by board id. */
async function listed(server: RunningServer): Promise<ReadonlyMap<string, Entry>> {
  const res = await fetch(`${server.baseUrl}${API_PREFIX}/agents`, {
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${server.ownerToken}` },
  });
  expect(res.status, "GET /api/agents should succeed").toBe(200);
  const listing = parseJson(await res.text(), ListingSchema);
  return new Map(entriesOfGroups(listing.projects).map((entry) => [String(entry["id"]), entry] as const));
}

/**
 * What an entry says about pinning: the millisecond its `pinnedAt` names, `absent` when it carries no such field,
 * `no entry` when there is no entry, or what is wrong with a `pinnedAt` that is not an ISO time.
 */
export function pinOf(entry: Entry | undefined): number | string {
  if (entry === undefined) return "no entry";
  if (!Object.hasOwn(entry, "pinnedAt")) return "absent";
  const value = entry["pinnedAt"];
  const iso = IsoSchema.safeParse(value);
  return iso.success ? Date.parse(iso.data) : `pinnedAt is not an ISO time: ${JSON.stringify(value)}`;
}

/** Waits until `/api/agents` lists every id of `ids`, and returns the listing. */
export async function waitListed(server: RunningServer, ids: readonly string[]): Promise<ReadonlyMap<string, Entry>> {
  let last: ReadonlyMap<string, Entry> = new Map();
  await vi.waitFor(async () => {
    last = await listed(server);
    expect(ids.filter((id) => !last.has(id)), "/api/agents should list these terminals").toEqual([]);
  }, WAIT);
  return last;
}

/** Waits until `/api/agents` shows `id` pinned at millisecond `ms`, or (null) carrying no `pinnedAt`. */
export async function waitListedPin(server: RunningServer, id: string, ms: number | null): Promise<void> {
  await vi.waitFor(async () => {
    expect(pinOf((await listed(server)).get(id)), `pinnedAt of ${id} in /api/agents`).toBe(ms ?? "absent");
  }, WAIT);
}

/** Opens the board's event stream (`/api/events`) as the owner, from the initial snapshot on. */
export function openEvents(server: RunningServer): Promise<BoardEventLog> {
  return BoardEventLog.open(server);
}

function entriesOfEvent(event: Entry): Entry[] {
  if (event["kind"] === "snapshot") {
    const parsed = z.object({ projects: z.array(GroupSchema) }).safeParse(event);
    return parsed.success ? entriesOfGroups(parsed.data.projects) : [];
  }
  const carried = event["agent"] ?? event["terminal"];
  const parsed = EntrySchema.safeParse(carried);
  return parsed.success ? [parsed.data] : [];
}

/** The newest version of `id` the event stream has pushed so far (snapshot, agent or terminal update). */
export function lastPushed(log: BoardEventLog, id: string): Entry | undefined {
  let newest: Entry | undefined;
  for (const event of log.events) {
    for (const entry of entriesOfEvent(event)) if (entry["id"] === id) newest = entry;
  }
  return newest;
}

/** Waits until the newest pushed version of `id` is pinned at millisecond `ms`, or (null) carries no `pinnedAt`. */
export async function waitPushedPin(log: BoardEventLog, id: string, ms: number | null): Promise<void> {
  await vi.waitFor(() => {
    expect(pinOf(lastPushed(log, id)), `latest /api/events pinnedAt for ${id}`).toBe(ms ?? "absent");
  }, WAIT);
}

/** Waits until the wall clock moves past `sinceMs` so a second pin would get a different timestamp. */
export async function waitClockPast(sinceMs: number): Promise<void> {
  await vi.waitFor(() => {
    expect(Date.now()).toBeGreaterThan(sinceMs);
  }, { timeout: 1_000, interval: 2 });
}
