// 密码请求后台（askpass-service.ts + askpass-socket-server.ts）的共用测试夹具。
// 客户端用 node:net 按约定的字节格式直接收发：[1 字节类型][4 字节大端长度][正文]，故意不经过产品代码里的编码函数，
// 这样命令工具那头照同一份格式写，两边才对得上。
// 被测模块经动态导入取得：模块还没写时类型检查照过，跑起来则失败。
// 用假时钟的测试：先 loadAskpassModules()，再 vi.useFakeTimers({ toFake: [...FAKE_CLOCK] })，再 startAskpass()；不传 now，靠假时钟管时间。
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";

const SERVICE_MODULE = new URL("../service/askpass-service.ts", import.meta.url).href;
const SOCKET_SERVER_MODULE = new URL("../adapters/askpass-socket-server.ts", import.meta.url).href;
const HEADER_BYTES = 5;

export const FAKE_CLOCK = ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] as const;
export const TTL_MS = 60_000;
export const CONTROL_FRAME = 1;
export const PASSWORD_FRAME = 2;

export interface OpenCommand {
  readonly program: string;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly reason: string;
  readonly terminalId: string | null;
}

export const PLAIN_COMMAND: OpenCommand = {
  program: "sudo", argv: ["true"], cwd: "/work/demo", reason: "demo", terminalId: null,
};

const TimeSchema = z.union([z.string(), z.number(), z.date()]).transform((raw) => new Date(raw).getTime());
const PendingListSchema = z.object({
  serverTime: TimeSchema,
  requests: z.array(z.object({
    requestId: z.string().min(1), program: z.string(), argv: z.array(z.string()), cwd: z.string(), reason: z.string(),
    terminalId: z.string().nullable(), prompt: z.string(), attempt: z.number(), requestedAt: TimeSchema, expiresAt: TimeSchema,
  })),
});
const ControlSchema = z.record(z.string(), z.unknown());
const OpenedSchema = z.object({ v: z.literal(1), type: z.literal("opened"), sessionToken: z.string().regex(/^[0-9a-f]{64}$/u) });
const PendingSchema = z.object({ v: z.literal(1), type: z.literal("pending"), requestId: z.string().min(1), expiresAt: z.iso.datetime() });

export type WireEvent =
  | { readonly control: Record<string, unknown> }
  | { readonly password: Buffer }
  | { readonly unknownFrame: number }
  | { readonly closed: true };

export function encodeFrame(type: number, body: Buffer): Buffer {
  return Buffer.concat([frameHeader(type, body.length), body]);
}

export function frameHeader(type: number, bodyBytes: number): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt8(type, 0);
  header.writeUInt32BE(bodyBytes, 1);
  return header;
}

export function controlFrame(message: object): Buffer {
  return encodeFrame(CONTROL_FRAME, Buffer.from(JSON.stringify(message), "utf8"));
}

function decodeEvent(type: number, body: Buffer): WireEvent {
  if (type === CONTROL_FRAME) return { control: parseJson(body.toString("utf8"), ControlSchema) };
  return type === PASSWORD_FRAME ? { password: body } : { unknownFrame: type };
}

export class WireClient {
  readonly socket: Socket;
  private buffered: Buffer = Buffer.alloc(0);
  private readonly events: WireEvent[] = [];
  private readonly waiters: ((event: WireEvent) => void)[] = [];

  constructor(socket: Socket) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => { this.accept(chunk); });
    // 对端先断开时可能报 ECONNRESET / EPIPE；随后一定有 close，断没断以 close 为准。
    socket.on("error", () => { socket.destroy(); });
    socket.on("close", () => { this.emit({ closed: true }); });
  }

  send(message: object): void {
    this.socket.write(controlFrame(message));
  }

  /** The next frame, or { closed: true } once the server has hung up. */
  next(): Promise<WireEvent> {
    const ready = this.events.shift();
    if (ready !== undefined) return Promise.resolve(ready);
    return new Promise((resolve) => { this.waiters.push(resolve); });
  }

  /** Everything still to come, up to and including { closed: true }. */
  async drain(): Promise<WireEvent[]> {
    const rest: WireEvent[] = [];
    for (;;) {
      const event = await this.next();
      rest.push(event);
      if ("closed" in event) return rest;
    }
  }

  async control(): Promise<Record<string, unknown>> {
    const event = await this.next();
    if (!("control" in event)) throw new Error(`expected a control frame, got ${inspect(event)}`);
    return event.control;
  }

  private emit(event: WireEvent): void {
    const waiter = this.waiters.shift();
    if (waiter === undefined) this.events.push(event);
    else waiter(event);
  }

  private accept(chunk: Buffer): void {
    this.buffered = Buffer.concat([this.buffered, chunk]);
    while (this.buffered.length >= HEADER_BYTES) {
      const end = HEADER_BYTES + this.buffered.readUInt32BE(1);
      if (this.buffered.length < end) return;
      const event = decodeEvent(this.buffered.readUInt8(0), Buffer.from(this.buffered.subarray(HEADER_BYTES, end)));
      this.buffered = this.buffered.subarray(end);
      this.emit(event);
    }
  }
}

async function callMethod(target: object, name: string, args: readonly unknown[]): Promise<unknown> {
  const method: unknown = Reflect.get(target, name);
  if (typeof method !== "function") throw new Error(`askpass object does not provide ${name}()`);
  const out: unknown = await Promise.resolve(Reflect.apply(method, target, args));
  return out;
}

async function callFactory(moduleUrl: string, name: string, options: object): Promise<object> {
  const mod: unknown = await import(moduleUrl);
  const factory: unknown = typeof mod === "object" && mod !== null ? Reflect.get(mod, name) : undefined;
  if (typeof factory !== "function") throw new Error(`${moduleUrl} does not export ${name}()`);
  const made: unknown = await Promise.resolve(Reflect.apply(factory, undefined, [options]));
  if (typeof made !== "object" || made === null) throw new Error(`${name}() did not return an object`);
  return made;
}

export async function loadAskpassModules(): Promise<void> {
  await import(SERVICE_MODULE);
  await import(SOCKET_SERVER_MODULE);
}

export interface AskpassServiceHandle {
  readonly raw: object;
  readonly listPending: () => Promise<z.infer<typeof PendingListSchema>>;
  readonly approve: (requestId: string, password: Buffer) => Promise<unknown>;
  readonly reject: (requestId: string) => Promise<unknown>;
  readonly close: () => Promise<unknown>;
}

export async function createService(options: object = {}): Promise<AskpassServiceHandle> {
  const raw = await callFactory(SERVICE_MODULE, "createAskpassService", { ttlMs: TTL_MS, logger: createNoopLogger(), ...options });
  return {
    raw,
    listPending: async () => PendingListSchema.parse(await callMethod(raw, "listPending", [])),
    approve: (requestId, password) => callMethod(raw, "approve", [requestId, password]),
    reject: (requestId) => callMethod(raw, "reject", [requestId]),
    close: () => callMethod(raw, "close", []),
  };
}

/** Records every logger call with full depth, so nothing hides in nested fields, Errors or Buffers. */
function createRecordingLogger(lines: string[]): ServerLogger {
  const record = (...args: readonly unknown[]): void => {
    lines.push(inspect(args, { depth: Infinity, maxStringLength: Infinity, maxArrayLength: Infinity, breakLength: Infinity }));
    lines.push(JSON.stringify(args));
  };
  return { ...createNoopLogger(), operation: record, usage: record, debug: record, info: record, warn: record, error: record };
}

const cleanups: (() => Promise<unknown> | undefined)[] = [];

export async function cleanupAskpass(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()?.();
}

export function makeStateDir(): string {
  const dir = mkdtempSync(join(process.env["ORCA_SHORT_SOCKET_DIR"] ?? tmpdir(), "ak-"));
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); return undefined; });
  const stateDir = join(dir, "s");
  mkdirSync(stateDir);
  return stateDir;
}

export function askpassSocketPath(stateDir: string): string {
  return join(stateDir, "askpass", "askpass.sock");
}

export async function connectWire(socketPath: string): Promise<WireClient> {
  const socket = connect(socketPath);
  cleanups.push(() => { socket.destroy(); return undefined; });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  return new WireClient(socket);
}

export class AskpassEnv {
  readonly stateDir: string;
  readonly socketPath: string;
  readonly logs: string[] = [];
  readonly changes: unknown[] = [];
  private readonly changeWaiters: (() => void)[] = [];
  private parts: { readonly service: AskpassServiceHandle; readonly server: object } | null = null;

  constructor(stateDir: string, socketPath: string) {
    this.stateDir = stateDir;
    this.socketPath = socketPath;
  }

  async start(ttlMs: number): Promise<void> {
    const logger = createRecordingLogger(this.logs);
    const onChanged = (change: unknown): void => {
      this.changes.push(change);
      for (const wake of this.changeWaiters.splice(0)) wake();
    };
    const service = await createService({ ttlMs, logger, onChanged });
    const server = await callFactory(SOCKET_SERVER_MODULE, "startAskpassSocketServer", { socketPath: this.socketPath, service: service.raw, logger });
    this.parts = { service, server };
    cleanups.push(async () => { await this.closeServer(); await service.close(); });
  }

  get service(): AskpassServiceHandle {
    return this.started().service;
  }

  closeServer(): Promise<unknown> {
    return callMethod(this.started().server, "close", []);
  }

  connect(): Promise<WireClient> {
    return connectWire(this.socketPath);
  }

  /** Resolves once onChanged has reported this outcome for this request. */
  async changed(requestId: string, changeKind: string): Promise<void> {
    const wanted = (change: unknown): boolean => typeof change === "object" && change !== null
      && Reflect.get(change, "requestId") === requestId && Reflect.get(change, "changeKind") === changeKind;
    while (!this.changes.some(wanted)) {
      await new Promise<void>((resolve) => { this.changeWaiters.push(resolve); });
    }
  }

  async open(command: OpenCommand = PLAIN_COMMAND): Promise<{ readonly client: WireClient; readonly sessionToken: string }> {
    const client = await this.connect();
    client.send({ v: 1, type: "open", ...command });
    return { client, sessionToken: OpenedSchema.parse(await client.control()).sessionToken };
  }

  async sendClaim(sessionToken: string, prompt = "Password:"): Promise<WireClient> {
    const client = await this.connect();
    client.send({ v: 1, type: "claim", sessionToken, prompt });
    return client;
  }

  async claim(sessionToken: string, prompt?: string): Promise<{ readonly client: WireClient; readonly requestId: string; readonly expiresAt: number }> {
    const client = await this.sendClaim(sessionToken, prompt);
    const { requestId, expiresAt } = PendingSchema.parse(await client.control());
    return { client, requestId, expiresAt: Date.parse(expiresAt) };
  }

  private started(): { readonly service: AskpassServiceHandle; readonly server: object } {
    if (this.parts === null) throw new Error("askpass server has not been started");
    return this.parts;
  }
}

export async function startAskpass(options: { readonly socketPath?: string; readonly ttlMs?: number } = {}): Promise<AskpassEnv> {
  const stateDir = makeStateDir();
  const env = new AskpassEnv(stateDir, options.socketPath ?? askpassSocketPath(stateDir));
  await env.start(options.ttlMs ?? TTL_MS);
  return env;
}

export function outcomeEvent(requestId: string, outcome: string): WireEvent {
  return { control: { v: 1, type: "outcome", requestId, outcome } };
}

export function deniedEvents(reason: string): WireEvent[] {
  return [{ control: { v: 1, type: "denied", reason } }, { closed: true }];
}

export function errorEvents(code: string): WireEvent[] {
  return [{ control: { v: 1, type: "error", code } }, { closed: true }];
}

export function notPending(reason: string): object {
  return { ok: false, code: "ASKPASS_REQUEST_NOT_PENDING", reason };
}

export function isWiped(password: Buffer): boolean {
  return password.every((byte) => byte === 0);
}
