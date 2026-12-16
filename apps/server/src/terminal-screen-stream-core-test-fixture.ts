import { createServer, type Server, type Socket } from "node:net";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";

// A fake herdr-core that speaks the `hc connect` protocol as observed on herdr-core 0.1.23:
// newline JSON-RPC until `hello {framed: true}`, then 9-byte frames (u32le channel, u8 kind, u32le length).
// Attach channels follow the real flow control: 256 KiB initial credit, CREDIT adds bytes, a backlog over
// 4 MiB is dropped and replaced by a full-screen redraw. Observers (`observe: true`) never change the size;
// interactive attaches resize the terminal and restore the most recently active attach (or headless size) on close.
const FRAME_DATA = 0;
const FRAME_CREDIT = 1;
const FRAME_CLOSE = 2;
const FRAME_RESIZE = 3;
const HEADER_BYTES = 9;
const INITIAL_CREDIT_BYTES = 256 * 1024;
const DROP_BACKLOG_BYTES = 4 * 1024 * 1024;
const MAX_DATA_FRAME_BYTES = 64 * 1024;
const HEADLESS_SIZE = { cols: 200, rows: 120 } as const;

const RpcRequestSchema = z.object({ id: z.union([z.number(), z.string()]).optional(), method: z.string(), params: z.record(z.string(), z.unknown()).optional() });

export interface FakeTerminalSpec { readonly address: string; readonly name: string; readonly cols: number; readonly rows: number }

type CloseCause = "client" | "connection" | "core";

export interface FakeAttach { readonly terminal: string; readonly params: Readonly<Record<string, unknown>>; dataSent: number; closedBy: CloseCause | null }

interface AttachState extends FakeAttach { readonly conn: FakeConnection; readonly channel: number; cols: number; rows: number; activeOrder: number; credit: number; queue: Buffer[]; queued: number }

interface TerminalState { readonly spec: FakeTerminalSpec; readonly createdMs: number; readonly pid: number; cols: number; rows: number; finished: boolean; lines: string[]; partial: string; frozen: boolean }

interface FakeConnection { readonly socket: Socket; framed: boolean; buf: Buffer; subscription: { readonly channel: number | null; readonly terminal: string | null } | null; nextChannel: number; readonly attaches: Map<number, AttachState> }

type RpcOutcome = { readonly result: unknown; readonly after: (() => void) | null } | { readonly error: { readonly code: number; readonly message: string; readonly data: { readonly kind: string } } };

function encodeFrame(channel: number, kind: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt32LE(channel, 0);
  header.writeUInt8(kind, 4);
  header.writeUInt32LE(payload.length, 5);
  return Buffer.concat([header, payload]);
}

/** RESIZE payload: u16le cols, u16le rows. */
function sizePayload(cols: number, rows: number): Buffer {
  return Buffer.from([cols & 0xff, cols >> 8, rows & 0xff, rows >> 8]);
}

const rpcError = (kind: string, message: string, code = -32000): RpcOutcome => ({ error: { code, message, data: { kind } } });

export class FakeHerdrCore {
  private readonly server: Server;
  private readonly terminals = new Map<string, TerminalState>();
  private readonly conns = new Set<FakeConnection>();
  private readonly listeners = new Set<() => void>();
  private readonly workDir: string;
  private seq = 0;
  private nextActiveOrder = 1;
  port = 0;

  private constructor(workDir: string, specs: readonly FakeTerminalSpec[]) {
    this.workDir = workDir;
    specs.forEach((spec, i) => {
      this.terminals.set(spec.address, { spec, createdMs: Date.parse("2026-12-09T08:00:00.000Z") + i, pid: 4000 + i, cols: spec.cols, rows: spec.rows, finished: false, lines: [], partial: "", frozen: false });
    });
    this.server = createServer((socket) => { this.accept(socket); });
  }

  static async start(workDir: string, specs: readonly FakeTerminalSpec[]): Promise<FakeHerdrCore> {
    const core = new FakeHerdrCore(workDir, specs);
    await new Promise<void>((resolve) => core.server.listen(0, "127.0.0.1", resolve));
    const addr = core.server.address();
    if (addr === null || typeof addr === "string") throw new Error("fake herdr-core did not bind a TCP port");
    core.port = addr.port;
    return core;
  }

  /** The terminal prints these bytes: every open attach channel gets them, under its credit. */
  write(address: string, text: string): void {
    const t = this.mustGet(address);
    const buf = Buffer.from(text, "utf8");
    const parts = (t.partial + text).split("\n");
    t.partial = parts.pop() ?? "";
    t.lines = [...t.lines, ...parts.map((line) => line.replace(/\r$/u, ""))].slice(-t.rows);
    for (const attach of this.openAttaches(address)) this.enqueue(attach, buf);
  }

  /** herdr-core changes the terminal size (another viewer took control): RESIZE frames and a `size` event. */
  resize(address: string, cols: number, rows: number): void {
    const t = this.mustGet(address);
    t.cols = cols;
    t.rows = rows;
    for (const attach of this.openAttaches(address)) {
      if (attach.params["resize_notifications"] === true) this.sendFrame(attach.conn, attach.channel, FRAME_RESIZE, sizePayload(cols, rows));
    }
    this.emitEvent("size", address, { cols, rows });
  }

  /** The terminal's program exits: CLOSE frames carry the reason, as herdr-core sends them. */
  exit(address: string, exitCode: number): void {
    this.mustGet(address).finished = true;
    const reason = { exit_code: exitCode, finished_ms: Date.now(), reason: "exited", signal: null };
    for (const attach of this.openAttaches(address)) {
      attach.closedBy = "core";
      this.sendFrame(attach.conn, attach.channel, FRAME_CLOSE, Buffer.from(JSON.stringify(reason), "utf8"));
    }
    this.emitEvent("finished", address, reason);
  }

  /** While frozen, no DATA leaves for this terminal even if credit is available. */
  setFrozen(address: string, frozen: boolean): void {
    this.mustGet(address).frozen = frozen;
    if (!frozen) for (const attach of this.openAttaches(address)) this.flush(attach);
  }

  size(address: string): { readonly cols: number; readonly rows: number } {
    const t = this.mustGet(address);
    return { cols: t.cols, rows: t.rows };
  }

  attaches(address: string): readonly FakeAttach[] {
    return [...this.conns].flatMap((conn) => [...conn.attaches.values()]).filter((a) => a.terminal === address);
  }

  /** Calls `listener` after every protocol step; returns the unsubscribe function. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async close(): Promise<void> {
    for (const conn of this.conns) conn.socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => { resolve(); }));
  }

  private notify(): void { for (const listener of [...this.listeners]) listener(); }

  private mustGet(address: string): TerminalState {
    const t = this.terminals.get(address);
    if (t === undefined) throw new Error(`fake herdr-core has no terminal ${address}`);
    return t;
  }

  private openAttaches(address: string): AttachState[] {
    return [...this.conns].flatMap((conn) => [...conn.attaches.values()]).filter((a) => a.terminal === address && a.closedBy === null);
  }

  private record(t: TerminalState): Record<string, unknown> {
    const cwd = this.workDir;
    return {
      address: t.spec.address, name: t.spec.name, labels: {}, argv: ["zsh"], cwd, state: t.finished ? "finished" : "live",
      created_ms: t.createdMs, title: "", turn: 0, reported: false, pid: t.pid, status: null, status_ms: null, cols: t.cols, rows: t.rows,
      exit_code: null, finished_ms: null, reason: null, signal: null, foreground: { pid: t.pid, name: "zsh", argv: ["zsh"], cwd },
    };
  }

  private redraw(t: TerminalState): Buffer { return Buffer.from(`\x1b[H\x1b[2J${[...t.lines, t.partial].join("\r\n")}`, "utf8"); }

  private accept(socket: Socket): void {
    const conn: FakeConnection = { socket, framed: false, buf: Buffer.alloc(0), subscription: null, nextChannel: 1, attaches: new Map() };
    this.conns.add(conn);
    socket.on("data", (chunk: Buffer) => { this.onData(conn, chunk); });
    socket.on("error", () => { socket.destroy(); });
    socket.on("close", () => { this.onConnectionClosed(conn); });
  }

  private onConnectionClosed(conn: FakeConnection): void {
    for (const attach of conn.attaches.values()) if (attach.closedBy === null) this.finishAttach(attach, "connection");
    conn.subscription = null;
    this.notify();
  }

  private onData(conn: FakeConnection, chunk: Buffer): void {
    conn.buf = Buffer.concat([conn.buf, chunk]);
    while (!conn.framed) {
      const nl = conn.buf.indexOf(0x0a);
      if (nl < 0) return;
      const line = conn.buf.subarray(0, nl).toString("utf8").trim();
      conn.buf = conn.buf.subarray(nl + 1);
      if (line.length > 0) this.onLine(conn, line);
    }
    while (conn.buf.length >= HEADER_BYTES) {
      const len = conn.buf.readUInt32LE(5);
      if (conn.buf.length < HEADER_BYTES + len) return;
      const channel = conn.buf.readUInt32LE(0);
      const kind = conn.buf.readUInt8(4);
      const payload = Buffer.from(conn.buf.subarray(HEADER_BYTES, HEADER_BYTES + len));
      conn.buf = conn.buf.subarray(HEADER_BYTES + len);
      this.onFrame(conn, channel, kind, payload);
    }
  }

  private onLine(conn: FakeConnection, line: string): void {
    const req = parseJson(line, RpcRequestSchema);
    const params = req.params ?? {};
    if (req.method === "hello") {
      const framed = params["framed"] === true;
      const result = { framed, version: "0.1.23", generation: 1, features: ["framed", "attach", "events", "resize_notifications"], methods: ["hello", "terminal.attach", "terminal.get", "terminal.list", "terminal.read", "events.subscribe", "machine.list"] };
      conn.socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
      conn.framed = framed;
      return;
    }
    this.reply(conn, req.id, this.dispatch(conn, req.method, params));
  }

  private onFrame(conn: FakeConnection, channel: number, kind: number, payload: Buffer): void {
    if (channel === 0 && kind === FRAME_DATA) {
      const req = parseJson(payload.toString("utf8"), RpcRequestSchema);
      this.reply(conn, req.id, this.dispatch(conn, req.method, req.params ?? {}));
      return;
    }
    const attach = conn.attaches.get(channel);
    if (attach === undefined || attach.closedBy !== null) return;
    if (kind === FRAME_CREDIT && payload.length >= 4) {
      attach.credit += payload.readUInt32LE(0);
      this.flush(attach);
    } else if (kind === FRAME_CLOSE) {
      this.finishAttach(attach, "client");
      this.sendFrame(conn, channel, FRAME_CLOSE, Buffer.alloc(0));
    } else if (kind === FRAME_RESIZE && payload.length >= 4 && attach.params["observe"] !== true) {
      const [nextCols, nextRows] = [payload.readUInt16LE(0), payload.readUInt16LE(2)];
      if (nextCols >= 1 && nextRows >= 1) {
        Object.assign(attach, { cols: nextCols, rows: nextRows, activeOrder: this.nextActiveOrder++ });
        this.resize(attach.terminal, nextCols, nextRows);
      }
    }
    this.notify();
  }

  private reply(conn: FakeConnection, id: number | string | undefined, outcome: RpcOutcome): void {
    const body = "error" in outcome ? { jsonrpc: "2.0", id, error: outcome.error } : { jsonrpc: "2.0", id, result: outcome.result };
    const text = JSON.stringify(body);
    if (conn.framed) this.sendFrame(conn, 0, FRAME_DATA, Buffer.from(text, "utf8"));
    else conn.socket.write(`${text}\n`);
    if ("after" in outcome && outcome.after !== null) outcome.after();
    this.notify();
  }

  private findTerminal(target: unknown): TerminalState | undefined {
    if (typeof target !== "string") return undefined;
    return this.terminals.get(target.slice(target.lastIndexOf("/") + 1));
  }

  private dispatch(conn: FakeConnection, method: string, params: Record<string, unknown>): RpcOutcome {
    const records = (): Record<string, unknown>[] => [...this.terminals.values()].map((t) => this.record(t));
    const found = this.findTerminal(params["terminal"]);
    switch (method) {
      case "events.subscribe": {
        if (params["terminal"] !== undefined && found === undefined) return rpcError("not_found", "no terminal");
        const only = found?.spec.address ?? null;
        conn.subscription = { channel: conn.framed ? conn.nextChannel++ : null, terminal: only };
        return { result: { channel: conn.subscription.channel, seq: this.seq, terminals: records().filter((r) => only === null || r["address"] === only) }, after: null };
      }
      case "terminal.list": return { result: { terminals: records(), hidden_finished: 0, machines: [] }, after: null };
      case "machine.list": return { result: { machines: [] }, after: null };
      case "terminal.get": return found === undefined ? rpcError("not_found", "no terminal") : { result: this.record(found), after: null };
      case "terminal.read": return found === undefined ? rpcError("not_found", "no terminal") : { result: { text: [...found.lines, found.partial].join("\n"), complete: true, how: "screen", why: null }, after: null };
      case "terminal.attach": return this.attach(conn, found, params);
      default: return rpcError("unknown_method", `unknown method "${method}"`, -32601);
    }
  }

  private attach(conn: FakeConnection, t: TerminalState | undefined, params: Record<string, unknown>): RpcOutcome {
    if (!conn.framed) return rpcError("usage", "terminal.attach needs a framed connection");
    if (t === undefined) return rpcError("not_found", "no terminal");
    if (t.finished) return rpcError("finished", `${t.spec.address} has finished`);
    const [cols, rows, interactive] = [params["cols"], params["rows"], params["observe"] !== true];
    const attach: AttachState = {
      terminal: t.spec.address, params: { ...params }, conn, channel: conn.nextChannel++,
      cols: interactive && typeof cols === "number" ? cols : t.cols, rows: interactive && typeof rows === "number" ? rows : t.rows,
      activeOrder: interactive ? this.nextActiveOrder++ : 0, credit: INITIAL_CREDIT_BYTES, queue: [], queued: 0, dataSent: 0, closedBy: null,
    };
    conn.attaches.set(attach.channel, attach);
    if (interactive && typeof cols === "number" && typeof rows === "number") this.resize(t.spec.address, cols, rows);
    const result = { channel: attach.channel, resize_notifications: params["resize_notifications"] === true, automatic_input: true, terminal: this.record(t) };
    return {
      result,
      after: () => {
        if (attach.params["resize_notifications"] === true) this.sendFrame(conn, attach.channel, FRAME_RESIZE, sizePayload(t.cols, t.rows));
        this.enqueue(attach, this.redraw(t));
      },
    };
  }

  private finishAttach(attach: AttachState, cause: CloseCause): void {
    Object.assign(attach, { closedBy: cause, queue: [], queued: 0 });
    if (attach.params["observe"] === true) return;
    let latest: AttachState | undefined;
    for (const candidate of this.openAttaches(attach.terminal)) {
      if (candidate.params["observe"] !== true && (latest === undefined || candidate.activeOrder > latest.activeOrder)) latest = candidate;
    }
    const next = latest ?? HEADLESS_SIZE;
    this.resize(attach.terminal, next.cols, next.rows);
  }

  private enqueue(attach: AttachState, bytes: Buffer): void {
    attach.queue.push(bytes);
    attach.queued += bytes.length;
    if (attach.queued > DROP_BACKLOG_BYTES) {
      const screen = this.redraw(this.mustGet(attach.terminal));
      attach.queue = [screen];
      attach.queued = screen.length;
    }
    this.flush(attach);
  }

  private flush(attach: AttachState): void {
    if (this.mustGet(attach.terminal).frozen) return;
    while (attach.closedBy === null && attach.credit > 0 && attach.queue.length > 0) {
      const head = attach.queue[0] ?? Buffer.alloc(0);
      const n = Math.min(attach.credit, head.length, MAX_DATA_FRAME_BYTES);
      this.sendFrame(attach.conn, attach.channel, FRAME_DATA, head.subarray(0, n));
      if (n < head.length) attach.queue[0] = head.subarray(n);
      else attach.queue.shift();
      attach.queued -= n;
      attach.credit -= n;
      attach.dataSent += n;
    }
    this.notify();
  }

  private sendFrame(conn: FakeConnection, channel: number, kind: number, payload: Buffer): void {
    if (!conn.socket.destroyed) conn.socket.write(encodeFrame(channel, kind, payload));
  }

  private emitEvent(type: string, terminal: string, data: unknown): void {
    this.seq += 1;
    const params = { seq: this.seq, type, terminal, data };
    for (const conn of this.conns) {
      const sub = conn.subscription;
      if (sub === null || (sub.terminal !== null && sub.terminal !== terminal)) continue;
      const line = `${JSON.stringify({ jsonrpc: "2.0", method: "event", params })}\n`;
      if (sub.channel !== null) this.sendFrame(conn, sub.channel, FRAME_DATA, Buffer.from(line, "utf8"));
      else conn.socket.write(line);
    }
    this.notify();
  }
}
