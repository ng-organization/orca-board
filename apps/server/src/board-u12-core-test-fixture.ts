import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import {
  HERDR_FRAME_CLOSE, HERDR_FRAME_DATA, HERDR_FRAME_RESIZE,
  decodeHerdrResizePayload, encodeHerdrFrame, encodeHerdrResizePayload,
} from "./adapters/herdr-framed-protocol.ts";

export const U12_PROJECT = "u12-proj";
export const U12_AGENT_ADDR = "t1";
export const U12_AGENT_ID = "m1:t1";
export const U12_AGENT_NAME = "u12-worker";
export const U12_PLAIN_ADDR = "t2";
export const U12_PLAIN_ID = "m1:t2";
export const U12_PLAIN_NAME = "u12-shell";
export const U12_AGENT_SCREEN_MARK = "U12_AGENT_TERM_READY";
export const U12_PLAIN_SCREEN_MARK = "U12_PLAIN_TERM_READY";

const BORN_MS = Date.parse("2026-12-10T09:00:00.000Z");
const INIT_COLS = 148;
const INIT_ROWS = 40;
const RPC_METHODS = [
  "hello", "events.subscribe", "terminal.list", "machine.list",
  "terminal.get", "terminal.read", "terminal.attach", "terminal.label",
];
const RpcReqSchema = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});
const LabelReqSchema = z.object({ terminal: z.string(), labels: z.record(z.string(), z.string()) });

interface U12TerminalRecord {
  readonly kind: "agent" | "plain";
  readonly address: string;
  readonly name: string;
  readonly cwd: string;
  readonly pid: number;
  cols: number;
  rows: number;
  screen: string;
  labels: Record<string, string>;
}

interface U12Client {
  readonly socket: Socket;
  buf: Buffer;
  framed: boolean;
  subChannel: number | null;
  subscribed: boolean;
  nextChannel: number;
  readonly attaches: Map<number, { readonly address: string; readonly resizeNotify: boolean }>;
}

function wireTerminal(rec: U12TerminalRecord): Record<string, unknown> {
  const isAgent = rec.kind === "agent";
  const bin = isAgent ? "claude" : "zsh";
  return {
    address: rec.address, name: rec.name, parent: null, labels: { ...rec.labels },
    cwd: rec.cwd, argv: [bin], state: "live", title: "", pid: rec.pid,
    cols: rec.cols, rows: rec.rows, created_ms: BORN_MS,
    turn: isAgent ? 1 : 0, reported: isAgent,
    status: isAgent ? { state: "working", app: "claude-code" } : null,
    status_ms: isAgent ? BORN_MS + 30_000 : null,
    foreground: { pid: rec.pid, name: bin, argv: [bin], cwd: rec.cwd },
  };
}

export class FakeU12Core {
  private readonly records = new Map<string, U12TerminalRecord>();
  private readonly clients = new Set<U12Client>();
  private readonly server: Server;
  private port = 0;
  private seq = 1;

  private constructor(projectDir: string) {
    this.records.set(U12_AGENT_ADDR, {
      kind: "agent", address: U12_AGENT_ADDR, name: U12_AGENT_NAME, cwd: projectDir,
      pid: 22_001, cols: INIT_COLS, rows: INIT_ROWS, screen: `${U12_AGENT_SCREEN_MARK}\r\n`, labels: {},
    });
    this.records.set(U12_PLAIN_ADDR, {
      kind: "plain", address: U12_PLAIN_ADDR, name: U12_PLAIN_NAME, cwd: projectDir,
      pid: 22_002, cols: INIT_COLS, rows: INIT_ROWS, screen: `${U12_PLAIN_SCREEN_MARK}\r\n`, labels: {},
    });
    this.server = createServer((socket) => { this.accept(socket); });
  }

  static async start(rootDir: string): Promise<FakeU12Core> {
    const projectDir = join(rootDir, U12_PROJECT);
    mkdirSync(projectDir, { recursive: true });
    execFileSync("git", ["init", "-q", projectDir], { stdio: "ignore" });
    const core = new FakeU12Core(projectDir);
    await new Promise<void>((done) => { core.server.listen(0, "127.0.0.1", done); });
    const addr = core.server.address();
    if (addr === null || typeof addr === "string") throw new Error("fake U12 core missing port");
    core.port = addr.port;
    return core;
  }

  writeRelay(dir: string): string {
    const binPath = join(dir, "u12-hc-relay");
    const lines = [
      "#!/usr/bin/env node",
      'import { connect } from "node:net";',
      `const sock = connect(${String(this.port)}, "127.0.0.1");`,
      "process.stdin.pipe(sock).pipe(process.stdout);",
      'sock.on("close", () => process.exit(0));',
      'sock.on("error", () => process.exit(1));',
    ];
    writeFileSync(binPath, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o755 });
    chmodSync(binPath, 0o755);
    return binPath;
  }

  sizeOf(address: string): { readonly cols: number; readonly rows: number } {
    const rec = this.records.get(address);
    if (rec === undefined) throw new Error(`missing terminal ${address}`);
    return { cols: rec.cols, rows: rec.rows };
  }

  labelsOf(address: string): Readonly<Record<string, string>> {
    const rec = this.records.get(address);
    if (rec === undefined) throw new Error(`missing terminal ${address}`);
    return { ...rec.labels };
  }

  async close(): Promise<void> {
    for (const c of this.clients) c.socket.destroy();
    await new Promise<void>((done) => { this.server.close(() => { done(); }); });
  }

  private accept(socket: Socket): void {
    const client: U12Client = { socket, buf: Buffer.alloc(0), framed: false, subChannel: null, subscribed: false, nextChannel: 1, attaches: new Map() };
    this.clients.add(client);
    socket.on("data", (chunk: Buffer) => { this.consumeData(client, chunk); });
    socket.on("error", () => { socket.destroy(); });
    socket.on("close", () => { this.clients.delete(client); });
  }

  private consumeData(client: U12Client, chunk: Buffer): void {
    client.buf = Buffer.concat([client.buf, chunk]);
    while (!client.framed) {
      const nl = client.buf.indexOf(0x0a);
      if (nl < 0) return;
      const line = client.buf.subarray(0, nl).toString("utf8").trim();
      client.buf = client.buf.subarray(nl + 1);
      if (line.length > 0) this.handleRpc(client, parseJson(line, RpcReqSchema));
    }
    while (client.buf.length >= 9) {
      const len = client.buf.readUInt32LE(5);
      if (client.buf.length < 9 + len) return;
      const [ch, kind, payload] = [client.buf.readUInt32LE(0), client.buf.readUInt8(4), Buffer.from(client.buf.subarray(9, 9 + len))];
      client.buf = client.buf.subarray(9 + len);
      this.handleFrame(client, ch, kind, payload);
    }
  }

  private handleFrame(client: U12Client, channel: number, kind: number, payload: Buffer): void {
    if (channel === 0 && kind === HERDR_FRAME_DATA) {
      this.handleRpc(client, parseJson(payload.toString("utf8"), RpcReqSchema));
      return;
    }
    const attach = client.attaches.get(channel);
    if (attach === undefined) return;
    if (kind === HERDR_FRAME_CLOSE) {
      client.attaches.delete(channel);
      if (!client.socket.destroyed) client.socket.write(encodeHerdrFrame(channel, HERDR_FRAME_CLOSE, Buffer.alloc(0)));
      return;
    }
    if (kind === HERDR_FRAME_RESIZE) {
      const dims = decodeHerdrResizePayload(payload);
      const rec = this.records.get(attach.address);
      if (dims !== null && rec !== undefined) {
        rec.cols = dims.cols;
        rec.rows = dims.rows;
        if (attach.resizeNotify && !client.socket.destroyed) {
          client.socket.write(encodeHerdrFrame(channel, HERDR_FRAME_RESIZE, encodeHerdrResizePayload(dims.cols, dims.rows)));
        }
      }
    }
  }

  private sendRpc(client: U12Client, id: string | number | undefined, body: Record<string, unknown>): void {
    if (id === undefined || client.socket.destroyed) return;
    const raw = JSON.stringify({ jsonrpc: "2.0", id, ...body });
    if (client.framed) client.socket.write(encodeHerdrFrame(0, HERDR_FRAME_DATA, Buffer.from(raw, "utf8")));
    else client.socket.write(`${raw}\n`);
  }

  private handleRpc(client: U12Client, req: z.infer<typeof RpcReqSchema>): void {
    const params = req.params ?? {};
    if (req.method === "hello") {
      const framed = params["framed"] === true;
      this.sendRpc(client, req.id, {
        result: {
          core: { id: "u12-core", name: "u12-host" }, framed, version: "0.1.23", generation: 1,
          features: ["framed", "attach", "events", "resize_notifications"], methods: RPC_METHODS,
        },
      });
      if (framed) client.framed = true;
      return;
    }
    if (req.method === "terminal.attach") {
      this.handleAttach(client, req.id, params);
      return;
    }
    this.sendRpc(client, req.id, this.handleSimpleRpc(client, req.method, params));
  }

  private handleAttach(client: U12Client, id: string | number | undefined, params: Readonly<Record<string, unknown>>): void {
    const addr = typeof params["terminal"] === "string" ? params["terminal"] : "";
    const rec = this.records.get(addr);
    if (rec === undefined) {
      this.sendRpc(client, id, { error: { code: -32000, message: "not_found" } });
      return;
    }
    if (params["observe"] !== true && typeof params["cols"] === "number" && typeof params["rows"] === "number") {
      rec.cols = params["cols"];
      rec.rows = params["rows"];
    }
    const channel = client.nextChannel;
    client.nextChannel += 1;
    const resizeNotify = params["resize_notifications"] === true;
    client.attaches.set(channel, { address: rec.address, resizeNotify });
    this.sendRpc(client, id, {
      result: { channel, resize_notifications: resizeNotify, automatic_input: true, terminal: wireTerminal(rec) },
    });
    if (!client.socket.destroyed) {
      if (resizeNotify) client.socket.write(encodeHerdrFrame(channel, HERDR_FRAME_RESIZE, encodeHerdrResizePayload(rec.cols, rec.rows)));
      client.socket.write(encodeHerdrFrame(channel, HERDR_FRAME_DATA, Buffer.from(rec.screen, "utf8")));
    }
  }

  private handleSimpleRpc(client: U12Client, method: string, params: Readonly<Record<string, unknown>>): Record<string, unknown> {
    const list = [...this.records.values()].map(wireTerminal);
    if (method === "events.subscribe") {
      client.subscribed = true;
      client.subChannel = client.framed ? client.nextChannel++ : null;
      return { result: { seq: this.seq, terminals: list, channel: client.subChannel } };
    }
    if (method === "terminal.list") return { result: { terminals: list, hidden_finished: 0, machines: [] } };
    if (method === "machine.list") return { result: { machines: [] } };
    if (method === "terminal.get") {
      const rec = typeof params["terminal"] === "string" ? this.records.get(params["terminal"]) : undefined;
      return rec !== undefined ? { result: wireTerminal(rec) } : { error: { code: -32000, message: "not_found" } };
    }
    if (method === "terminal.read") {
      const rec = typeof params["terminal"] === "string" ? this.records.get(params["terminal"]) : undefined;
      return { result: { text: rec?.screen ?? "", complete: true, how: "screen", why: null } };
    }
    if (method === "terminal.label") return this.updateLabels(params);
    return { error: { code: -32601, message: "unknown method" } };
  }

  private updateLabels(params: Readonly<Record<string, unknown>>): Record<string, unknown> {
    const parsed = LabelReqSchema.safeParse(params);
    if (!parsed.success) return { error: { code: -32602, message: "invalid_params" } };
    const rec = this.records.get(parsed.data.terminal);
    if (rec === undefined) return { error: { code: -32000, message: "not_found" } };
    for (const [k, v] of Object.entries(parsed.data.labels)) {
      if (v === "") Reflect.deleteProperty(rec.labels, k);
      else rec.labels[k] = v;
    }
    const labelsCopy = { ...rec.labels };
    queueMicrotask(() => { this.emitLabels(rec.address, labelsCopy); });
    return { result: wireTerminal(rec) };
  }

  private emitLabels(address: string, labels: Record<string, string>): void {
    this.seq += 1;
    const line = `${JSON.stringify({ jsonrpc: "2.0", method: "event", params: { seq: this.seq, type: "labels", terminal: address, data: { labels } } })}\n`;
    for (const c of this.clients) {
      if (!c.subscribed || c.socket.destroyed) continue;
      if (c.subChannel !== null) c.socket.write(encodeHerdrFrame(c.subChannel, HERDR_FRAME_DATA, Buffer.from(line, "utf8")));
      else c.socket.write(line);
    }
  }
}
