import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, ListAgentsOutputSchema, parseJson } from "@orca-board/contract";
import { expect, vi } from "vitest";
import { z } from "zod";
import { fakeHcExecWireResult } from "./adapters/herdr-exec-test-fixture.ts";
import { HERDR_FRAME_DATA, encodeHerdrFrame } from "./adapters/herdr-framed-protocol.ts";
import { API_PREFIX, startServer, type RunningServer } from "./index.ts";

// A fake herdr-core for the "seen" label (#385). It keeps every terminal's labels, answers `terminal.label`
// the way `hc schema` (0.1.23) describes it (`key=` removes a key) and pushes the whole label set as a
// `labels` event afterwards. Each `hc connect` the backend spawns is relayed here over loopback TCP; the
// connection speaks newline JSON-RPC until `hello {framed: true}`, then RPC on frame channel 0.

/** One Claude Code terminal whose current turn is finished (`done`). `address` may carry a machine prefix. */
export interface SeenTerminalSpec { readonly address: string; readonly turn: number; readonly labels?: Readonly<Record<string, string>> }

/** A `terminal.label` call as herdr-core received it, failed ones included. */
interface LabelCall { readonly terminal: string; readonly labels: Readonly<Record<string, string>> }

/** The remote machine of `withRemote` environments; the backend gives the first remote machine the code `m2`. */
export const REMOTE_MACHINE_NAME = "box2";

const REMOTE_MACHINE = { name: REMOTE_MACHINE_NAME, target: "ssh", id: "box2-core-id", host: "box2.invalid", session: "box2-session", version: "0.1.23", state: "connected" };
const CREATED_MS = Date.parse("2026-12-09T08:00:00.000Z");
const FRAME_HEADER = 9;
const RpcRequestSchema = z.object({ id: z.union([z.number(), z.string()]).optional(), method: z.string(), params: z.record(z.string(), z.unknown()).optional() });
const LabelMapSchema = z.record(z.string(), z.string());

interface CoreTerminal { readonly address: string; turn: number; labels: Record<string, string> }
interface CoreConn { readonly socket: Socket; pending: Buffer; framed: boolean; eventChannel: number | null; subscribed: boolean }
type Answer = { readonly result: unknown; readonly then?: () => void } | { readonly error: { readonly code: number; readonly message: string; readonly data: { readonly kind: string } } };

const fail = (code: number, kind: string): Answer => ({ error: { code, message: kind, data: { kind } } });

class FakeSeenCore {
  readonly labelCalls: LabelCall[] = [];
  /** While true every `terminal.label` answers herdr-core's `unavailable` error and changes nothing. */
  failLabelWrites = false;
  port = 0;
  private readonly terminals = new Map<string, CoreTerminal>();
  private readonly conns = new Set<CoreConn>();
  private readonly noConnWaiters = new Set<() => void>();
  private readonly hasActiveBackend: () => boolean;
  private readonly server: Server;
  private readonly machines: readonly Record<string, unknown>[];
  private readonly workDir: string;
  private seq = 1;

  private constructor(workDir: string, specs: readonly SeenTerminalSpec[], withRemote: boolean, hasActiveBackend: () => boolean) {
    this.workDir = workDir;
    this.machines = withRemote ? [REMOTE_MACHINE] : [];
    this.hasActiveBackend = hasActiveBackend;
    this.replaceTerminals(specs);
    this.server = createServer((socket) => { this.accept(socket); });
  }

  static async start(workDir: string, specs: readonly SeenTerminalSpec[], withRemote: boolean, hasActiveBackend: () => boolean = () => false): Promise<FakeSeenCore> {
    const core = new FakeSeenCore(workDir, specs, withRemote, hasActiveBackend);
    await new Promise<void>((resolve) => core.server.listen(0, "127.0.0.1", resolve));
    const addr = core.server.address();
    if (addr === null || typeof addr === "string") throw new Error("fake herdr-core did not bind a TCP port");
    core.port = addr.port;
    return core;
  }

  /** Replaces what herdr-core holds without telling anyone (used while the backend is stopped). */
  replaceTerminals(specs: readonly SeenTerminalSpec[]): void {
    if (this.hasActiveBackend() || this.conns.size > 0) throw new Error("replaceTerminals requires a stopped backend with no active connections; stop the server or use env.restart(server, whileStopped)");
    this.terminals.clear();
    for (const spec of specs) this.terminals.set(spec.address, { address: spec.address, turn: spec.turn, labels: { ...(spec.labels ?? {}) } });
  }

  /** Resolves immediately when no clients are connected, or once the last connection closes. */
  waitNoConnections(): Promise<void> {
    if (this.conns.size === 0) return Promise.resolve();
    return new Promise<void>((resolve) => { this.noConnWaiters.add(resolve); });
  }

  /** The labels herdr-core currently holds for `address`. */
  labelsOf(address: string): Readonly<Record<string, string>> {
    const t = this.terminals.get(address);
    if (t === undefined) throw new Error(`fake herdr-core has no terminal ${address}`);
    return { ...t.labels };
  }

  /** Someone else (another viewer) sets the terminal's whole label set: subscribers get a `labels` event. */
  setLabelsElsewhere(address: string, labels: Readonly<Record<string, string>>): void {
    const t = this.terminals.get(address);
    if (t === undefined) throw new Error(`fake herdr-core has no terminal ${address}`);
    t.labels = { ...labels };
    this.emit("labels", address, { labels: { ...t.labels } });
  }

  async close(): Promise<void> {
    for (const conn of this.conns) conn.socket.destroy();
    this.conns.clear();
    this.flushNoConnWaiters();
    await new Promise<void>((resolve) => { this.server.close(() => { resolve(); }); });
  }

  private flushNoConnWaiters(): void { for (const resolve of this.noConnWaiters) resolve(); this.noConnWaiters.clear(); }

  private record(t: CoreTerminal): Record<string, unknown> {
    return {
      address: t.address, name: `seen-${t.address.replace("/", "-")}`, parent: null, labels: { ...t.labels },
      argv: ["claude"], cwd: this.workDir, state: "live", created_ms: CREATED_MS, title: "", turn: t.turn, reported: true,
      status: { state: "done", app: "claude-code", msg: "" }, status_ms: CREATED_MS + 5_000, foreground: null,
    };
  }

  private records(): Record<string, unknown>[] { return [...this.terminals.values()].map((t) => this.record(t)); }

  private find(target: unknown): CoreTerminal | undefined {
    if (typeof target !== "string") return undefined;
    return this.terminals.get(target) ?? [...this.terminals.values()].find((t) => this.record(t)["name"] === target);
  }

  private accept(socket: Socket): void {
    const conn: CoreConn = { socket, pending: Buffer.alloc(0), framed: false, eventChannel: null, subscribed: false };
    this.conns.add(conn);
    socket.on("data", (chunk: Buffer) => { this.onData(conn, chunk); });
    socket.on("error", () => { socket.destroy(); });
    socket.on("close", () => { this.conns.delete(conn); if (this.conns.size === 0) this.flushNoConnWaiters(); });
  }

  private onData(conn: CoreConn, chunk: Buffer): void {
    conn.pending = Buffer.concat([conn.pending, chunk]);
    for (;;) {
      const text = conn.framed ? this.takeFrame(conn) : this.takeLine(conn);
      if (text === undefined) return;
      if (text !== null) this.handle(conn, text);
    }
  }

  /** Next newline-delimited request; null for a blank line, undefined when incomplete. */
  private takeLine(conn: CoreConn): string | null | undefined {
    const end = conn.pending.indexOf(0x0a);
    if (end < 0) return undefined;
    const line = conn.pending.subarray(0, end).toString("utf8").trim();
    conn.pending = conn.pending.subarray(end + 1);
    return line.length > 0 ? line : null;
  }

  /** Next RPC request on channel 0; null for frames on other channels, undefined when incomplete. */
  private takeFrame(conn: CoreConn): string | null | undefined {
    if (conn.pending.length < FRAME_HEADER) return undefined;
    const total = FRAME_HEADER + conn.pending.readUInt32LE(5);
    if (conn.pending.length < total) return undefined;
    const isRpc = conn.pending.readUInt32LE(0) === 0 && conn.pending.readUInt8(4) === HERDR_FRAME_DATA;
    const body = conn.pending.subarray(FRAME_HEADER, total).toString("utf8");
    conn.pending = conn.pending.subarray(total);
    return isRpc ? body : null;
  }

  private send(conn: CoreConn, channel: number, text: string): void {
    if (conn.socket.destroyed) return;
    conn.socket.write(conn.framed ? encodeHerdrFrame(channel, HERDR_FRAME_DATA, Buffer.from(text, "utf8")) : `${text}\n`);
  }

  private handle(conn: CoreConn, text: string): void {
    const req = parseJson(text, RpcRequestSchema);
    const params = req.params ?? {};
    const answer = this.answer(conn, req.method, params);
    const body = "error" in answer ? { jsonrpc: "2.0", id: req.id, error: answer.error } : { jsonrpc: "2.0", id: req.id, result: answer.result };
    this.send(conn, 0, JSON.stringify(body));
    if (req.method === "hello" && params["framed"] === true) conn.framed = true;
    if ("result" in answer) answer.then?.();
  }

  private answer(conn: CoreConn, method: string, params: Readonly<Record<string, unknown>>): Answer {
    switch (method) {
      case "hello": return { result: { core: { id: "seen-local-core", name: "seen-local" }, framed: params["framed"] === true, version: "0.1.23" } };
      case "events.subscribe": return this.subscribe(conn);
      case "terminal.list": return { result: { terminals: this.records(), hidden_finished: 0, machines: this.machines } };
      case "machine.list": return { result: { machines: this.machines } };
      case "terminal.get": {
        const t = this.find(params["terminal"]);
        return t === undefined ? fail(-32000, "not_found") : { result: this.record(t) };
      }
      case "terminal.label": return this.label(params);
      case "machine.exec": return { result: fakeHcExecWireResult({ code: 128 }) };
      default: return fail(-32601, "method_not_found");
    }
  }

  private subscribe(conn: CoreConn): Answer {
    conn.subscribed = true;
    conn.eventChannel = conn.framed ? 1 : null;
    return { result: { seq: this.seq, terminals: this.records(), channel: conn.eventChannel } };
  }

  private label(params: Readonly<Record<string, unknown>>): Answer {
    const labels = LabelMapSchema.safeParse(params["labels"]);
    const target = typeof params["terminal"] === "string" ? params["terminal"] : "";
    if (!labels.success) return fail(-32602, "invalid_params");
    this.labelCalls.push({ terminal: target, labels: { ...labels.data } });
    if (this.failLabelWrites) return fail(-32000, "unavailable");
    const t = this.find(target);
    if (t === undefined) return fail(-32000, "not_found");
    for (const [key, value] of Object.entries(labels.data)) {
      if (value === "") Reflect.deleteProperty(t.labels, key);
      else t.labels[key] = value;
    }
    return { result: this.record(t), then: () => { this.emit("labels", t.address, { labels: { ...t.labels } }); } };
  }

  private emit(type: string, terminal: string, data: unknown): void {
    this.seq += 1;
    const line = JSON.stringify({ jsonrpc: "2.0", method: "event", params: { seq: this.seq, type, terminal, data } });
    for (const conn of this.conns) if (conn.subscribed) this.send(conn, conn.eventChannel ?? 0, line);
  }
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
      stopPromise ??= (async () => { try { await raw.stop(); await core.waitNoConnections(); } finally { onStopped(); } })();
      return stopPromise;
    },
  };
}

/** Runs `body` against a fake herdr-core holding `specs`; every backend it boots shares one temporary ORCA_HOME. */
export async function withSeenEnv(specs: readonly SeenTerminalSpec[], options: { readonly withRemote: boolean }, body: (env: SeenEnv) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "orca-seen-label-"));
  const workDir = join(dir, "work");
  mkdirSync(workDir, { recursive: true });
  let booting = 0;
  const active = new Map<RunningServer, RunningServer>();
  const core = await FakeSeenCore.start(workDir, specs, options.withRemote, () => booting > 0 || active.size > 0);
  const relay = join(dir, "hc-relay");
  writeFileSync(relay, ["#!/usr/bin/env node", 'import { connect } from "node:net";', `const core = connect({ host: "127.0.0.1", port: ${String(core.port)} });`, "process.stdin.pipe(core).pipe(process.stdout);", "core.on('close', () => process.exit(0));", "core.on('error', () => process.exit(1));"].join("\n") + "\n", { encoding: "utf8", mode: 0o755 });
  const env = { ORCA_HOME: join(dir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: relay, HC_SESSION: "orca-seen-label-test", XDG_RUNTIME_DIR: join(dir, "xdg-runtime"), XDG_DATA_HOME: join(dir, "xdg-data") };
  const boot = async (): Promise<RunningServer> => {
    booting += 1;
    try {
      const raw = await startServer({ configOptions: { env, homeDir: dir } });
      const server = wrapSeenServer(raw, core, () => { active.delete(server); });
      active.set(server, raw);
      return server;
    } finally { booting -= 1; }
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
  return { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${server.ownerToken}`, "content-type": "application/json" };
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
export async function markRead(server: RunningServer, agentId: string, upToTurn: number): Promise<{ readonly status: number; readonly body: unknown }> {
  const res = await fetch(`${server.baseUrl}${API_PREFIX}/agents/${encodeURIComponent(agentId)}/read`, {
    method: "POST", headers: ownerHeaders(server), body: JSON.stringify({ upToTurn }),
  });
  return { status: res.status, body: parseJson(await res.text(), z.unknown()) };
}

const DiagnosticLineSchema = z.object({ event: z.string() });

/** Event names of the backend's persisted diagnostic log, oldest first. */
export function diagnosticEvents(server: RunningServer): readonly string[] {
  const path = join(server.config.paths.logDir, "diagnostic.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter((line) => line.trim().length > 0).map((line) => parseJson(line, DiagnosticLineSchema).event);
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
