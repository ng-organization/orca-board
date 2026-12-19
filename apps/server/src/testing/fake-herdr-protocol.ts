import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import {
  HERDR_FRAME_DATA,
  HERDR_FRAME_RESIZE,
  encodeHerdrFrame,
  encodeHerdrResizePayload,
  type HerdrFramedParser,
} from "../adapters/herdr-framed-protocol.ts";
import type { HerdrMachineState } from "../adapters/herdr-types.ts";

export interface FakeHerdrTerminalSpec {
  readonly address: string;
  readonly cols?: number;
  readonly rows?: number;
  readonly name?: string;
  readonly screen?: string;
  readonly labels?: Readonly<Record<string, string>>;
}

export interface FakeHerdrMachineSpec {
  readonly name: string;
  readonly state?: HerdrMachineState;
}

export type FakeRpcMethodHandler = (params: unknown) => unknown;

export interface FakeHerdrCallRecord {
  readonly method: string;
  readonly params: unknown;
}

interface FakeHerdrTopologyOptions {
  readonly terminals?: readonly FakeHerdrTerminalSpec[];
  readonly machines?: readonly FakeHerdrMachineSpec[];
  readonly framed?: boolean;
}

interface FakeHerdrHookOptions {
  readonly handlers?: Readonly<Record<string, FakeRpcMethodHandler>>;
  readonly onAttachInput?: (terminalId: string, data: Uint8Array) => void;
  readonly onAttachResize?: (terminalId: string, cols: number, rows: number) => void;
}

export type FakeHerdrServerOptions = FakeHerdrTopologyOptions & FakeHerdrHookOptions;

export interface FakeHerdrServerHandle {
  readonly hcBin: string;
  emitEvent(event: unknown): void;
  emitScreenOutput(terminalId: string, data: Uint8Array | string): void;
  disconnectAll(): void;
  setHandler(method: string, handler: FakeRpcMethodHandler | undefined): void;
  getCalls(): readonly FakeHerdrCallRecord[];
  close(): Promise<void>;
}

export interface RpcErrorBody {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

interface FakeAttachBinding {
  readonly terminalId: string;
  readonly resizeNotifications: boolean;
  readonly observe: boolean;
}

export type RpcOutcome =
  | { readonly ok: true; readonly result: unknown; readonly after?: () => void }
  | { readonly ok: false; readonly error: RpcErrorBody };

export interface FakeClientState {
  readonly socket: Socket;
  readonly attaches: Map<number, FakeAttachBinding>;
  framed: boolean;
  lineBuffer: Buffer;
  frameParser: HerdrFramedParser | null;
  subscribed: boolean;
  subChannel: number | null;
  subTerminal: string | null;
  nextChannel: number;
}

const RpcRequestSchema = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string(),
  params: z.unknown().optional(),
});

export type RpcRequest = z.infer<typeof RpcRequestSchema>;

export type ParseRpcOutcome =
  | { readonly ok: true; readonly request: RpcRequest }
  | { readonly ok: false; readonly reason: string };

const ThrownRpcErrorSchema = z.object({
  code: z.number().int(),
  message: z.string().optional(),
  data: z.unknown().optional(),
});

const ParamsRecordSchema = z.record(z.string(), z.unknown());

export const LabelParamsSchema = z.object({
  terminal: z.string(),
  labels: z.record(z.string(), z.string()),
});

export const ResizeParamsSchema = z.object({
  terminal: z.string(),
  cols: z.number().int().min(1).max(65535),
  rows: z.number().int().min(1).max(65535),
});

export const RunParamsSchema = z.object({
  argv: z.array(z.string()).optional(),
  name: z.string().nullable().optional(),
  cwd: z.string().optional(),
  labels: z.record(z.string(), z.string()).optional(),
});

export const AttachParamsSchema = z.object({
  terminal: z.string(),
  cols: z.number().int().min(1).max(65535).optional(),
  rows: z.number().int().min(1).max(65535).optional(),
  observe: z.boolean().optional(),
  resize_notifications: z.boolean().optional(),
});

export function asParamsRecord(params: unknown): Record<string, unknown> {
  const parsed = ParamsRecordSchema.safeParse(params);
  return parsed.success ? { ...parsed.data } : {};
}

export function rpcOk(result: unknown, after?: () => void): RpcOutcome {
  return after === undefined ? { ok: true, result } : { ok: true, result, after };
}

export function rpcErr(code: number, message: string, data?: unknown): RpcOutcome {
  return {
    ok: false,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

export function errorFromThrown(err: unknown): RpcErrorBody {
  const fallbackMessage = err instanceof Error ? err.message : String(err);
  const parsed = ThrownRpcErrorSchema.safeParse(err);
  if (parsed.success) {
    return {
      code: parsed.data.code,
      message: err instanceof Error ? err.message : (parsed.data.message ?? fallbackMessage),
      ...(parsed.data.data !== undefined ? { data: parsed.data.data } : {}),
    };
  }
  return { code: -32000, message: fallbackMessage };
}

export function parseRpcText(text: string): ParseRpcOutcome {
  try {
    return { ok: true, request: parseJson(text, RpcRequestSchema) };
  } catch (err: unknown) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function")
    && value !== null
    && "then" in value
    && typeof value.then === "function"
  );
}

export function writeRpcMessage(
  client: FakeClientState,
  id: number | string | null | undefined,
  outcome: RpcOutcome,
): void {
  if (id === undefined || client.socket.destroyed) return;
  const envelope = outcome.ok
    ? { jsonrpc: "2.0", id, result: outcome.result === undefined ? null : outcome.result }
    : { jsonrpc: "2.0", id, error: outcome.error };
  const body = JSON.stringify(envelope);
  if (client.framed) {
    client.socket.write(encodeHerdrFrame(0, HERDR_FRAME_DATA, Buffer.from(body, "utf8")));
    return;
  }
  client.socket.write(`${body}\n`);
}

export function assertValidDimension(value: number | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new RangeError(`invalid terminal ${name}: ${String(value)}`);
  }
  return value;
}

export function sendResizeFrame(client: FakeClientState, channel: number, cols: number, rows: number): void {
  if (!client.socket.destroyed) {
    client.socket.write(encodeHerdrFrame(channel, HERDR_FRAME_RESIZE, encodeHerdrResizePayload(cols, rows)));
  }
}

export function writeFakeHcRelay(port: number): { readonly dir: string; readonly bin: string } {
  const dir = mkdtempSync(join(tmpdir(), "orca-fake-herdr-"));
  const bin = join(dir, "hc");
  const script = [
    "#!/usr/bin/env node",
    'const { connect } = require("node:net");',
    `const socket = connect({ host: "127.0.0.1", port: ${String(port)} });`,
    "const finish = (code) => { socket.destroy(); process.exit(code); };",
    'process.stdin.on("error", () => finish(0));',
    'process.stdout.on("error", () => finish(0));',
    'socket.on("error", () => finish(1));',
    'socket.on("close", () => process.exit(0));',
    "process.stdin.pipe(socket);",
    "socket.pipe(process.stdout);",
    "",
  ].join("\n");
  writeFileSync(bin, script, { encoding: "utf8", mode: 0o755 });
  chmodSync(bin, 0o755);
  return { dir, bin };
}
