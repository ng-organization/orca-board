import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { request, type ClientRequest, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import { z } from "zod";
import { startServer, type RunningServer } from "./index.ts";
import { FakeHerdrCore, type FakeTerminalSpec } from "./terminal-screen-stream-core-test-fixture.ts";
import { measureLoopbackTcpQueuedBytes } from "./testing/host-process-inspection-test-fixture.ts";

export interface ScreenStreamEnv { readonly core: FakeHerdrCore; readonly server: RunningServer }

const liveClients = new Set<ScreenStreamClient>();

/**
 * Starts the fake herdr-core and a real backend whose `hc` binary is a relay: every `hc connect` the backend
 * spawns is piped byte for byte to the fake core over loopback TCP, so the core sees exactly the backend's frames.
 */
export async function withScreenStreamEnv(specs: readonly FakeTerminalSpec[], run: (env: ScreenStreamEnv) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "orca-screen-stream-"));
  const workDir = join(dir, "work");
  mkdirSync(workDir, { recursive: true });
  const core = await FakeHerdrCore.start(workDir, specs);
  let server: RunningServer | null = null;
  try {
    server = await startServer({
      configOptions: {
        env: { ORCA_HOME: join(dir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: core.hcBin, HC_SESSION: "orca-screen-stream-test", XDG_RUNTIME_DIR: join(dir, "xdg-rt"), XDG_DATA_HOME: join(dir, "xdg-data") },
        homeDir: "/home/dev",
      },
    });
    await run({ core, server });
  } finally {
    for (const client of liveClients) client.close();
    liveClients.clear();
    await server?.stop();
    await core.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

export function ownerHeaders(token: string): Record<string, string> {
  return { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${token}` };
}

export function screenStreamPath(terminalId: string): string {
  return `/api/terminals/${encodeURIComponent(terminalId)}/screen/stream`;
}

/**
 * Resolves with the time `pred` first held. `pred` is re-checked on every change `source` reports and every
 * 25 ms (for conditions that are about time passing); `giveUp` may end the wait early with a reason.
 */
export function waitUntil(
  source: { onChange(listener: () => void): () => void },
  pred: () => boolean, timeoutMs: number, label: string, giveUp: () => string | null = () => null,
): Promise<number> {
  return new Promise((resolve, reject) => {
    let off = (): void => undefined;
    const finish = (err: Error | null): void => {
      clearTimeout(timer);
      clearInterval(poll);
      off();
      if (err === null) resolve(performance.now()); else reject(err);
    };
    const check = (): void => {
      if (pred()) {
        finish(null);
        return;
      }
      const reason = giveUp();
      if (reason !== null) finish(new Error(`${label}: ${reason}`));
    };
    const timer = setTimeout(() => { finish(new Error(`${label} not within ${String(timeoutMs)} ms`)); }, timeoutMs);
    const poll = setInterval(check, 25);
    off = source.onChange(check);
    check();
  });
}

export interface ScreenEvent { readonly name: string; readonly payload: Readonly<Record<string, unknown>>; readonly at: number }

const PayloadSchema = z.record(z.string(), z.unknown());

function eventName(sseEvent: string | null, payload: Readonly<Record<string, unknown>>): string {
  if (sseEvent !== null && sseEvent !== "message") return sseEvent;
  for (const key of ["kind", "type", "event"]) {
    const value = payload[key];
    if (typeof value === "string") return value;
  }
  return "message";
}

function parseSseBlock(block: string, at: number): ScreenEvent | null {
  let sseEvent: string | null = null;
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) sseEvent = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /u, ""));
  }
  if (data.length === 0) return sseEvent === null ? null : { name: sseEvent, payload: {}, at };
  const parsed = PayloadSchema.safeParse(parseJson(data.join("\n"), z.unknown()));
  const payload = parsed.success ? parsed.data : {};
  return { name: eventName(sseEvent, payload), payload, at };
}

/**
 * One subscriber of the screen stream over plain HTTP. Event names come from the SSE `event:` field, or from a
 * `kind` / `type` / `event` field of the JSON payload when the SSE name is the generic `message`.
 */
export class ScreenStreamClient {
  status = 0;
  contentType = "";
  body = "";
  ended = false;
  /** Total decoded bytes of all `output` events so far. */
  outputBytes = 0;
  readonly events: ScreenEvent[] = [];
  private tail = Buffer.alloc(0);
  private readonly watched = new Map<string, boolean>();
  private readonly req: ClientRequest;
  private res: IncomingMessage | null = null;
  private pending = "";
  private readonly decoder = new TextDecoder();
  private readonly listeners = new Set<() => void>();

  constructor(baseUrl: string, token: string, terminalId: string) {
    this.req = request(`${baseUrl}${screenStreamPath(terminalId)}`, { headers: { ...ownerHeaders(token), accept: "text/event-stream" } });
    this.req.on("response", (res) => { this.onResponse(res); });
    this.req.on("error", () => { this.markEnded(); });
    this.req.end();
    liveClients.add(this);
  }

  /** Decoded bytes of every `output` event from `fromIndex` on, in order. */
  outputSince(fromIndex = 0): Buffer {
    const chunks = this.events.slice(fromIndex).filter((e) => e.name === "output").map((e) => {
      const data = e.payload["data"];
      return typeof data === "string" ? Buffer.from(data, "base64") : Buffer.alloc(0);
    });
    return Buffer.concat(chunks);
  }

  /** Starts watching later `output` bytes for `needle` (also across event boundaries); the result says if seen. */
  watchOutput(needle: string): () => boolean {
    this.watched.set(needle, false);
    return () => this.watched.get(needle) === true;
  }

  /** Resolves with the arrival time once `pred` holds; fails early when the stream has ended without it. */
  waitFor(pred: () => boolean, timeoutMs: number, label: string): Promise<number> {
    const ended = (): string | null => (this.ended ? `the stream ended (HTTP ${String(this.status)} ${this.body.slice(0, 300)})` : null);
    return waitUntil(this, pred, timeoutMs, `screen stream: ${label}`, ended);
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  waitForEvent(name: string, timeoutMs: number): Promise<ScreenEvent> {
    const find = (): ScreenEvent | undefined => this.events.find((e) => e.name === name);
    return this.waitFor(() => find() !== undefined, timeoutMs, `event "${name}"`).then(() => find() ?? { name, payload: {}, at: 0 });
  }

  /** The error code of a failed subscription: from a non-200 JSON body or from an SSE `error` event. */
  errorCode(): string | null {
    const fromPayload = (payload: unknown): string | null => {
      const parsed = z.object({ code: z.string() }).safeParse(payload);
      return parsed.success ? parsed.data.code : null;
    };
    if (this.status !== 0 && this.status !== 200) {
      const body = z.unknown().safeParse(this.body.length > 0 ? parseJson(this.body, z.unknown()) : null);
      return body.success ? fromPayload(body.data) : null;
    }
    const errorEvent = this.events.find((e) => e.name === "error");
    return errorEvent === undefined ? null : fromPayload(errorEvent.payload);
  }

  /** Local TCP port of this subscriber's connection. */
  localPort(): number { return this.req.socket?.localPort ?? 0; }

  /** Bytes already read from the socket but not yet handed to this client as `data`. */
  bufferedBytes(): number { return (this.res?.readableLength ?? 0) + (this.req.socket?.readableLength ?? 0); }

  pause(): void { this.res?.pause(); }
  resume(): void { this.res?.resume(); }
  close(): void { this.req.destroy(); }

  private onResponse(res: IncomingMessage): void {
    this.res = res;
    this.status = res.statusCode ?? 0;
    this.contentType = res.headers["content-type"] ?? "";
    res.on("data", (chunk: Buffer) => { this.onChunk(chunk); });
    res.on("end", () => { this.markEnded(); });
    res.on("close", () => { this.markEnded(); });
    this.notify();
  }

  private onChunk(chunk: Buffer): void {
    const text = this.decoder.decode(chunk, { stream: true });
    if (this.status !== 200) {
      this.body += text;
      return;
    }
    this.pending = (this.pending + text).replace(/\r\n/gu, "\n");
    let cut = this.pending.indexOf("\n\n");
    while (cut >= 0) {
      const event = parseSseBlock(this.pending.slice(0, cut), performance.now());
      this.pending = this.pending.slice(cut + 2);
      if (event !== null) this.record(event);
      cut = this.pending.indexOf("\n\n");
    }
    this.notify();
  }

  private record(event: ScreenEvent): void {
    this.events.push(event);
    const data = event.payload["data"];
    if (event.name !== "output" || typeof data !== "string") return;
    const bytes = Buffer.from(data, "base64");
    this.outputBytes += bytes.length;
    const window = Buffer.concat([this.tail, bytes]);
    for (const [needle, seen] of this.watched) if (!seen && window.includes(needle)) this.watched.set(needle, true);
    this.tail = window.subarray(Math.max(0, window.length - 8192));
  }

  private markEnded(): void {
    this.ended = true;
    this.notify();
  }

  private notify(): void { for (const listener of [...this.listeners]) listener(); }
}

/**
 * Bytes the kernel holds for one loopback TCP connection right now: the server end's unsent queue plus the
 * client end's unread queue (Linux `/proc/net/tcp*`, macOS `lsof`). Data there has already left the backend.
 */
export function loopbackQueuedBytes(clientPort: number, serverPort: number): number {
  return measureLoopbackTcpQueuedBytes(clientPort, serverPort);
}
