import { connect, createServer, type Server, type Socket } from "node:net";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import {
  HERDR_FRAME_AUTOMATIC_INPUT,
  HERDR_FRAME_DATA,
} from "./adapters/herdr-framed-protocol.ts";

// Two loopback TCP proxies for the board live-terminal browser tests.
// HerdrCoreTap sits between the backend's `hc connect` relays and the fake herdr-core: it records every
// request and frame the backend sends (so a test can prove no input ever reaches the terminal), can cut the
// framed connections (herdr-core link errors), and can make chosen terminals look like reported AI agents.
// NetworkCut sits between the browser and the backend: it can drop every connection and refuse new ones
// (network down), then accept again, and can be pointed at a restarted backend.
const HEADER_BYTES = 9;
const INPUT_METHOD_RE = /(send|input|paste|key|write|type|put|interrupt|signal|kill)/iu;

const RpcSchema = z.object({ method: z.string(), params: z.record(z.string(), z.unknown()).optional() }).loose();
const ReplySchema = z.object({ result: z.record(z.string(), z.unknown()) }).loose();

/** Not every line or frame is JSON (terminal bytes are not); only a JSON syntax error means "not JSON". */
function parseJsonOrUndefined(text: string): unknown {
  try {
    return parseJson(text, z.unknown());
  } catch (err: unknown) {
    if (err instanceof SyntaxError) return undefined;
    throw err;
  }
}

function tryParse<T>(text: string, schema: z.ZodType<T>): T | null {
  const parsed = schema.safeParse(parseJsonOrUndefined(text));
  return parsed.success ? parsed.data : null;
}

function encodeFrame(channel: number, kind: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt32LE(channel, 0);
  header.writeUInt8(kind, 4);
  header.writeUInt32LE(payload.length, 5);
  return Buffer.concat([header, payload]);
}

/** Splits one direction of an `hc connect` byte stream: newline JSON until `framed` is set, then 9-byte-header frames. */
class HcStreamSplitter {
  framed = false;
  private buf = Buffer.alloc(0);
  private readonly onLine: (line: string) => void;
  private readonly onFrame: (channel: number, kind: number, payload: Buffer) => void;

  constructor(onLine: (line: string) => void, onFrame: (channel: number, kind: number, payload: Buffer) => void) {
    this.onLine = onLine;
    this.onFrame = onFrame;
  }

  push(chunk: Buffer): void {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      if (!this.framed) {
        const nl = this.buf.indexOf(0x0a);
        if (nl < 0) return;
        const line = this.buf.subarray(0, nl).toString("utf8");
        this.buf = this.buf.subarray(nl + 1);
        this.onLine(line);
        continue;
      }
      if (this.buf.length < HEADER_BYTES) return;
      const len = this.buf.readUInt32LE(5);
      if (this.buf.length < HEADER_BYTES + len) return;
      const channel = this.buf.readUInt32LE(0);
      const kind = this.buf.readUInt8(4);
      const payload = Buffer.from(this.buf.subarray(HEADER_BYTES, HEADER_BYTES + len));
      this.buf = this.buf.subarray(HEADER_BYTES + len);
      this.onFrame(channel, kind, payload);
    }
  }
}

interface Pair { readonly client: Socket; readonly upstream: Socket; readonly fromClient: HcStreamSplitter }

/** Fields that turn a fake terminal record into a live AI agent that reports its status. */
export interface AgentLook { readonly pid: number; readonly app: string; readonly command: string }

export class HerdrCoreTap {
  port = 0;
  /** Every RPC request the backend sent, in order (`hello` included). */
  readonly calls: { readonly method: string; readonly params: Readonly<Record<string, unknown>> }[] = [];
  /** Every non-RPC frame the backend sent: channel and kind (0 DATA, 1 CREDIT, 2 CLOSE, 3 RESIZE). */
  readonly frames: { readonly channel: number; readonly kind: number }[] = [];
  private readonly server: Server;
  private readonly pairs = new Set<Pair>();
  private readonly looks: ReadonlyMap<string, AgentLook>;
  private readonly corePort: number;

  private constructor(corePort: number, looks: ReadonlyMap<string, AgentLook>) {
    this.corePort = corePort;
    this.looks = looks;
    this.server = createServer((client) => { this.accept(client); });
  }

  static async start(corePort: number, looks: ReadonlyMap<string, AgentLook>): Promise<HerdrCoreTap> {
    const tap = new HerdrCoreTap(corePort, looks);
    tap.port = await listenLoopback(tap.server);
    return tap;
  }

  /** Position in the logs; pass it to `inputSince` to look only at what came later. */
  mark(): { readonly calls: number; readonly frames: number } {
    return { calls: this.calls.length, frames: this.frames.length };
  }

  /** Anything after `from` that would type into, paste into or signal a terminal. */
  inputSince(from: { readonly calls: number; readonly frames: number }): string[] {
    const calls = this.calls.slice(from.calls).filter((c) => INPUT_METHOD_RE.test(c.method.replace(/^terminal\./u, "")))
      .map((c) => `rpc ${c.method}`);
    const frames = this.frames.slice(from.frames)
      .filter((f) => f.channel !== 0 && (f.kind === HERDR_FRAME_DATA || f.kind === HERDR_FRAME_AUTOMATIC_INPUT))
      .map((f) => `frame kind=${String(f.kind)} channel=${String(f.channel)}`);
    return [...calls, ...frames];
  }

  /** Breaks every framed connection between the backend and herdr-core, as a link error would. */
  cutFramed(): number {
    const framed = [...this.pairs].filter((p) => p.fromClient.framed);
    for (const p of framed) destroyPair(p);
    return framed.length;
  }

  async close(): Promise<void> {
    for (const p of this.pairs) destroyPair(p);
    await new Promise<void>((resolve) => { this.server.close(() => { resolve(); }); });
  }

  private accept(client: Socket): void {
    const upstream = connect(this.corePort, "127.0.0.1");
    const fromClient = new HcStreamSplitter(
      (line) => { this.onClientLine(fromClient, line); },
      (channel, kind, payload) => { this.onClientFrame(channel, kind, payload); },
    );
    const subscriptionChannels = new Set<number>();
    const fromCore: HcStreamSplitter = new HcStreamSplitter(
      (line) => { client.write(`${this.rewriteLine(line, fromCore, subscriptionChannels)}\n`); },
      (channel, kind, payload) => { client.write(encodeFrame(channel, kind, this.rewriteFrame(channel, kind, payload, subscriptionChannels))); },
    );
    const pair: Pair = { client, upstream, fromClient };
    this.pairs.add(pair);
    client.on("data", (chunk: Buffer) => { fromClient.push(chunk); upstream.write(chunk); });
    upstream.on("data", (chunk: Buffer) => { fromCore.push(chunk); });
    for (const s of [client, upstream]) {
      s.on("error", () => { destroyPair(pair); });
      s.on("close", () => { destroyPair(pair); this.pairs.delete(pair); });
    }
  }

  private onClientLine(splitter: HcStreamSplitter, line: string): void {
    const rpc = tryParse(line, RpcSchema);
    if (rpc === null) return;
    this.calls.push({ method: rpc.method, params: rpc.params ?? {} });
    if (rpc.method === "hello" && rpc.params?.["framed"] === true) splitter.framed = true;
  }

  private onClientFrame(channel: number, kind: number, payload: Buffer): void {
    const rpc = channel === 0 && kind === HERDR_FRAME_DATA ? tryParse(payload.toString("utf8"), RpcSchema) : null;
    if (rpc !== null) this.calls.push({ method: rpc.method, params: rpc.params ?? {} });
    else this.frames.push({ channel, kind });
  }

  private rewriteLine(line: string, splitter: HcStreamSplitter, subscriptionChannels: Set<number>): string {
    const reply = tryParse(line, ReplySchema);
    if (reply?.result["framed"] === true && typeof reply.result["version"] === "string") splitter.framed = true;
    return this.rewriteJsonText(line, subscriptionChannels);
  }

  private rewriteFrame(channel: number, kind: number, payload: Buffer, subscriptionChannels: Set<number>): Buffer {
    if (kind !== HERDR_FRAME_DATA || (channel !== 0 && !subscriptionChannels.has(channel))) return payload;
    const text = payload.toString("utf8");
    return Buffer.from(text.split("\n").map((part) => this.rewriteJsonText(part, subscriptionChannels)).join("\n"), "utf8");
  }

  private rewriteJsonText(text: string, subscriptionChannels: Set<number>): string {
    if (text.trim().length === 0) return text;
    const value = parseJsonOrUndefined(text);
    if (value === undefined) return text;
    const reply = ReplySchema.safeParse(value);
    const channel = reply.success ? reply.data.result["channel"] : undefined;
    if (reply.success && typeof channel === "number" && Array.isArray(reply.data.result["terminals"])) subscriptionChannels.add(channel);
    return JSON.stringify(this.applyLooks(value));
  }

  private applyLooks(value: unknown): unknown {
    if (Array.isArray(value)) return value.map((v) => this.applyLooks(v));
    if (typeof value !== "object" || value === null) return value;
    const entries = Object.entries(value).map(([k, v]) => [k, this.applyLooks(v)] as const);
    const obj: Record<string, unknown> = Object.fromEntries(entries);
    const address = obj["address"];
    const look = typeof address === "string" && Array.isArray(obj["argv"]) ? this.looks.get(address) : undefined;
    if (look === undefined) return obj;
    const cwd = typeof obj["cwd"] === "string" ? obj["cwd"] : "/";
    return {
      ...obj, argv: [look.command], pid: look.pid, reported: true, turn: 1,
      status: { state: "done", app: look.app, msg: "" }, status_ms: Date.parse("2026-12-09T08:01:00.000Z"),
      foreground: { pid: look.pid, name: look.command, argv: [look.command], cwd },
    };
  }
}

function destroyPair(p: { readonly client: Socket; readonly upstream: Socket }): void {
  p.client.destroy();
  p.upstream.destroy();
}

async function listenLoopback(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("proxy did not bind a TCP port");
  return addr.port;
}

export class NetworkCut {
  port = 0;
  /** Connections refused while the network was down (the page kept trying). */
  refused = 0;
  private targetPort: number;
  private down = false;
  private readonly server: Server;
  private readonly pairs = new Set<{ readonly client: Socket; readonly upstream: Socket }>();

  private constructor(targetPort: number) {
    this.targetPort = targetPort;
    this.server = createServer((client) => { this.accept(client); });
  }

  static async start(targetPort: number): Promise<NetworkCut> {
    const net = new NetworkCut(targetPort);
    net.port = await listenLoopback(net.server);
    return net;
  }

  /** Network down: every open connection is dropped and new ones are refused until `restore`. */
  cut(): void {
    this.down = true;
    for (const p of this.pairs) destroyPair(p);
  }

  restore(): void { this.down = false; }

  /** Sends later connections to another backend port (a restarted backend). */
  retarget(port: number): void { this.targetPort = port; }

  async close(): Promise<void> {
    for (const p of this.pairs) destroyPair(p);
    await new Promise<void>((resolve) => { this.server.close(() => { resolve(); }); });
  }

  private accept(client: Socket): void {
    if (this.down) {
      this.refused += 1;
      client.destroy();
      return;
    }
    const pair = { client, upstream: connect(this.targetPort, "127.0.0.1") };
    this.pairs.add(pair);
    client.pipe(pair.upstream);
    pair.upstream.pipe(client);
    for (const s of [client, pair.upstream]) {
      s.on("error", () => { destroyPair(pair); });
      s.on("close", () => { destroyPair(pair); this.pairs.delete(pair); });
    }
  }
}
