import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, ListAgentsOutputSchema, parseJson } from "@orca-board/contract";
import { expect, vi } from "vitest";
import { z } from "zod";
import { API_PREFIX, startServer, type RunningServer } from "./index.ts";
import {
  FakeHerdrLabelCore,
  startFakeHerdrServer,
  type FakeHerdrServerHandle,
  type FakeHerdrTerminalSpec,
} from "./testing/fake-herdr-server.ts";

// Shared fake herdr-core wrapper for the "seen" label (#385) built on startFakeHerdrServer.

/** One Claude Code terminal whose current turn is finished (`done`). `address` may carry a machine prefix. */
export interface SeenTerminalSpec {
  readonly address: string;
  readonly turn: number;
  readonly labels?: Readonly<Record<string, string>>;
}

/** The remote machine of `withRemote` environments; the backend gives the first remote machine the code `m2`. */
export const REMOTE_MACHINE_NAME = "box2";
const CREATED_MS = Date.parse("2026-12-09T08:00:00.000Z");

function toSeenSpec(workDir: string, spec: SeenTerminalSpec): FakeHerdrTerminalSpec {
  return {
    address: spec.address,
    name: `seen-${spec.address.replace("/", "-")}`,
    argv: ["claude"],
    cwd: workDir,
    createdMs: CREATED_MS,
    turn: spec.turn,
    reported: true,
    status: { state: "done", app: "claude-code", msg: "" },
    statusMs: CREATED_MS + 5_000,
    foreground: null,
    ...(spec.labels !== undefined ? { labels: spec.labels } : {}),
  };
}

class FakeSeenCore extends FakeHerdrLabelCore {
  /** While true every `terminal.label` answers herdr-core's `unavailable` error and changes nothing. */
  failLabelWrites = false;
  readonly hcBin: string;
  private readonly workDir: string;
  private readonly hasActiveBackend: () => boolean;

  private constructor(
    handle: FakeHerdrServerHandle,
    workDir: string,
    hasActiveBackend: () => boolean,
  ) {
    super(handle);
    this.hcBin = handle.hcBin;
    this.workDir = workDir;
    this.hasActiveBackend = hasActiveBackend;
  }

  static async start(
    workDir: string,
    specs: readonly SeenTerminalSpec[],
    withRemote: boolean,
    hasActiveBackend: () => boolean = () => false,
  ): Promise<FakeSeenCore> {
    let coreRef: FakeSeenCore | null = null;
    const handle = await startFakeHerdrServer({
      framed: true,
      coreInfo: { id: "seen-local-core", name: "seen-local" },
      defaultExecExitCode: 128,
      emitLabelsOnWrite: true,
      matchTerminalByName: true,
      terminals: specs.map((spec) => toSeenSpec(workDir, spec)),
      machines: withRemote
        ? [{ name: REMOTE_MACHINE_NAME, id: "box2-core-id", session: "box2-session", state: "connected" }]
        : [],
      onLabelCall: (call) => {
        coreRef?.labelCalls.push(call);
        if (coreRef?.failLabelWrites === true) {
          return { code: -32000, message: "unavailable", data: { kind: "unavailable" } };
        }
        return null;
      },
    });
    const core = new FakeSeenCore(handle, workDir, hasActiveBackend);
    coreRef = core;
    return core;
  }

  /** Replaces what herdr-core holds without telling anyone (used while the backend is stopped). */
  replaceTerminals(specs: readonly SeenTerminalSpec[]): void {
    if (this.hasActiveBackend() || this.handle.connectionCount() > 0) {
      throw new Error(
        "replaceTerminals requires a stopped backend with no active connections; stop the server or use env.restart(server, whileStopped)",
      );
    }
    this.handle.replaceTerminals(specs.map((spec) => toSeenSpec(this.workDir, spec)));
  }

  /** Resolves immediately when no clients are connected, or once the last connection closes. */
  waitNoConnections(): Promise<void> { return this.handle.waitForNoConnections(); }
}

export interface SeenEnv {
  readonly core: FakeSeenCore;
  /** Starts a backend on the shared data directory (ORCA_HOME) and the fake herdr-core. */
  boot(): Promise<RunningServer>;
  /** Stops `server`, optionally runs `whileStopped` once all connections close, and starts a fresh backend. */
  restart(server: RunningServer, whileStopped?: () => void | Promise<void>): Promise<RunningServer>;
}

function wrapSeenServer(raw: RunningServer, core: FakeSeenCore, onStopped: () => void): RunningServer {
  let stopPromise: Promise<void> | null = null;
  return {
    ...raw,
    stop(): Promise<void> {
      stopPromise ??= (async () => {
        try {
          await raw.stop();
          await core.waitNoConnections();
        } finally {
          onStopped();
        }
      })();
      return stopPromise;
    },
  };
}

/** Runs `body` against a fake herdr-core holding `specs`; every backend it boots shares one temporary ORCA_HOME. */
export async function withSeenEnv(
  specs: readonly SeenTerminalSpec[],
  options: { readonly withRemote: boolean },
  body: (env: SeenEnv) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "orca-seen-label-"));
  const workDir = join(dir, "work");
  mkdirSync(workDir, { recursive: true });
  let booting = 0;
  const active = new Map<RunningServer, RunningServer>();
  const core = await FakeSeenCore.start(workDir, specs, options.withRemote, () => booting > 0 || active.size > 0);
  const env = {
    ORCA_HOME: join(dir, "orca-home"),
    ORCA_PORT: "0",
    ORCA_HC_BIN: core.hcBin,
    HC_SESSION: "orca-seen-label-test",
    XDG_RUNTIME_DIR: join(dir, "xdg-runtime"),
    XDG_DATA_HOME: join(dir, "xdg-data"),
  };
  const boot = async (): Promise<RunningServer> => {
    booting += 1;
    try {
      const raw = await startServer({ configOptions: { env, homeDir: dir } });
      const server = wrapSeenServer(raw, core, () => { active.delete(server); });
      active.set(server, raw);
      return server;
    } finally {
      booting -= 1;
    }
  };
  const restart = async (server: RunningServer, whileStopped?: () => void | Promise<void>): Promise<RunningServer> => {
    await server.stop();
    await core.waitNoConnections();
    if (whileStopped !== undefined) await whileStopped();
    return boot();
  };
  try {
    await body({ core, boot, restart });
  } finally {
    for (const raw of active.values()) await raw.stop();
    active.clear();
    await core.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function ownerHeaders(server: RunningServer): Record<string, string> {
  return {
    [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
    authorization: `Bearer ${server.ownerToken}`,
    "content-type": "application/json",
  };
}

/** `agents.list` as the owner: agent id to status. */
export async function listStatuses(server: RunningServer): Promise<ReadonlyMap<string, string>> {
  const res = await fetch(`${server.baseUrl}${API_PREFIX}/agents`, { headers: ownerHeaders(server) });
  const out = parseJson(await res.text(), ListAgentsOutputSchema);
  return new Map(out.projects.flatMap((group) => group.agents.map((agent) => [agent.id, agent.status] as const)));
}

/** Waits until `agents.list` shows every agent of `expected` with that status. */
export async function waitForStatuses(server: RunningServer, expected: Readonly<Record<string, string>>): Promise<void> {
  await vi.waitFor(async () => {
    const statuses = await listStatuses(server);
    expect(Object.fromEntries(Object.keys(expected).map((id) => [id, statuses.get(id) ?? "absent"]))).toEqual(expected);
  }, { timeout: 2_000, interval: 20 });
}

/** `agents.markRead` as the board sends it (`upToTurn` = the agent's turn). */
export async function markRead(
  server: RunningServer,
  agentId: string,
  upToTurn: number,
): Promise<{ readonly status: number; readonly body: unknown }> {
  const res = await fetch(`${server.baseUrl}${API_PREFIX}/agents/${encodeURIComponent(agentId)}/read`, {
    method: "POST",
    headers: ownerHeaders(server),
    body: JSON.stringify({ upToTurn }),
  });
  return { status: res.status, body: parseJson(await res.text(), z.unknown()) };
}

const DiagnosticLineSchema = z.object({ event: z.string() });

/** Event names of the backend's persisted diagnostic log, oldest first. */
export function diagnosticEvents(server: RunningServer): readonly string[] {
  const path = join(server.config.paths.logDir, "diagnostic.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => parseJson(line, DiagnosticLineSchema).event);
}

const SseDataSchema = z.record(z.string(), z.unknown());
const UpsertSchema = z.object({ kind: z.literal("agent_upserted"), agent: z.object({ id: z.string(), status: z.string() }) });

/** The board's SSE stream (`/api/events`) as the owner, collected from the initial snapshot on. */
export class BoardEventLog {
  readonly events: Readonly<Record<string, unknown>>[] = [];
  private readonly abort = new AbortController();
  private readError: string | null = null;

  private constructor() { /* use BoardEventLog.open */ }

  static async open(server: RunningServer): Promise<BoardEventLog> {
    const log = new BoardEventLog();
    const res = await fetch(`${server.baseUrl}${API_PREFIX}/events`, { headers: ownerHeaders(server), signal: log.abort.signal });
    const reader = res.body?.getReader();
    if (res.status !== 200 || reader === undefined) throw new Error(`board events answered HTTP ${String(res.status)}`);
    log.pump(reader).catch((err: unknown) => { log.readError = err instanceof Error ? err.message : "unknown read error"; });
    await vi.waitFor(() => { expect(log.events.some((e) => e["kind"] === "snapshot")).toBe(true); }, { timeout: 2_000, interval: 20 });
    return log;
  }

  /** How many `agent_upserted` events so far carried `agentId` with `status`. */
  upserts(agentId: string, status: string): number {
    if (this.readError !== null && !this.abort.signal.aborted) throw new Error(`board events stream failed: ${this.readError}`);
    return this.events.filter((e) => {
      const parsed = UpsertSchema.safeParse(e);
      return parsed.success && parsed.data.agent.id === agentId && parsed.data.agent.status === status;
    }).length;
  }

  close(): void { this.abort.abort(); }

  private async pump(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let buffered = "";
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return;
      buffered += decoder.decode(chunk.value, { stream: true });
      const blocks = buffered.split("\n\n");
      buffered = blocks.pop() ?? "";
      for (const block of blocks) this.takeBlock(block);
    }
  }

  private takeBlock(block: string): void {
    const data = block.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
    if (data.length > 0) this.events.push(parseJson(data, SseDataSchema));
  }
}
