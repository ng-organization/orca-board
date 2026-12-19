import { chmodSync, copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import {
  HERDR_FRAME_DATA, HERDR_FRAME_RESIZE, encodeHerdrFrame, encodeHerdrResizePayload, type HerdrFramedParser,
} from "../adapters/herdr-framed-protocol.ts";
import type { HerdrCoreInfo, HerdrForegroundSchema, HerdrMachineState, HerdrStatus } from "../adapters/herdr-types.ts";

type HerdrForeground = z.infer<typeof HerdrForegroundSchema>;

export interface FakeHerdrTerminalSpec {
  readonly address: string;
  readonly cols?: number;
  readonly rows?: number;
  readonly name?: string | null;
  readonly parent?: string | null;
  readonly argv?: readonly string[];
  readonly cwd?: string;
  readonly state?: "live" | "finished";
  readonly createdMs?: number;
  readonly finishedMs?: number | null;
  readonly exitCode?: number | null;
  readonly reason?: string | null;
  readonly pid?: number;
  readonly title?: string;
  readonly turn?: number;
  readonly reported?: boolean;
  readonly status?: HerdrStatus | null;
  readonly statusMs?: number | null;
  readonly foreground?: HerdrForeground | null;
  readonly screen?: string;
  readonly labels?: Readonly<Record<string, string>>;
}

export interface FakeHerdrMachineSpec {
  readonly name: string;
  readonly state?: HerdrMachineState;
  readonly id?: string;
  readonly session?: string | null;
}

export type FakeRpcMethodHandler = (params: unknown) => unknown;

export interface FakeHerdrCallRecord {
  readonly method: string;
  readonly params: unknown;
}

export type FakeAttachCloseCause = "client" | "connection" | "core";

export interface FakeHerdrAttachRecord {
  readonly terminal: string;
  readonly params: Readonly<Record<string, unknown>>;
  dataSent: number;
  closedBy: FakeAttachCloseCause | null;
}

export interface RpcErrorBody {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

interface FakeHerdrBehaviorOptions {
  readonly terminals?: readonly FakeHerdrTerminalSpec[];
  readonly machines?: readonly FakeHerdrMachineSpec[];
  readonly framed?: boolean;
  readonly coreInfo?: HerdrCoreInfo;
  readonly defaultExecExitCode?: number;
  readonly emitLabelsOnWrite?: boolean;
  readonly emitSizeEventOnResize?: boolean;
  readonly matchTerminalByName?: boolean;
  readonly stripAttachMachinePrefix?: boolean;
  readonly restoreSizeOnDetach?: { readonly cols: number; readonly rows: number };
  readonly portFile?: string;
  readonly unrefServer?: boolean;
}

interface FakeHerdrHookOptions {
  readonly handlers?: Readonly<Record<string, FakeRpcMethodHandler>>;
  readonly initialAttachOutput?: (terminalId: string) => Uint8Array | string | null;
  readonly backlogRedraw?: (terminalId: string) => Uint8Array | string;
  readonly onLabelCall?: (call: {
    readonly terminal: string;
    readonly labels: Readonly<Record<string, string>>;
  }) => RpcErrorBody | null;
  readonly onMachineListServed?: () => void;
  readonly onProtocolStep?: () => void;
  readonly onAttachInput?: (terminalId: string, data: Uint8Array) => void;
  readonly onAttachResize?: (terminalId: string, cols: number, rows: number) => void;
}

export type FakeHerdrServerOptions = FakeHerdrBehaviorOptions & FakeHerdrHookOptions;

export type FakeTerminalPatch = Partial<Omit<FakeHerdrTerminalSpec, "address">>;

export interface FakeHerdrServerHandle {
  readonly hcBin: string;
  readonly port: number;
  writeRelayIn(dir: string, filename?: string): string;
  connectionCount(): number;
  waitForNoConnections(): Promise<void>;
  emitEvent(event: unknown): void;
  emitScreenOutput(terminalId: string, data: Uint8Array | string): void;
  disconnectAll(): void;
  setHandler(method: string, handler: FakeRpcMethodHandler | undefined): void;
  getCalls(): readonly FakeHerdrCallRecord[];
  readTerminalLabels(address: string): Readonly<Record<string, string>>;
  readTerminalSize(address: string): { readonly cols: number; readonly rows: number };
  replaceTerminals(terminals: readonly FakeHerdrTerminalSpec[]): void;
  upsertTerminal(spec: FakeHerdrTerminalSpec, emitCreated?: boolean): Record<string, unknown>;
  patchTerminal(address: string, patch: FakeTerminalPatch): Record<string, unknown>;
  setTerminalLabels(address: string, labels: Readonly<Record<string, string>>, emitLabelsEvent?: boolean): void;
  resizeTerminal(address: string, cols: number, rows: number): void;
  exitTerminal(address: string, exitCode: number): void;
  removeTerminal(address: string, emitRemoved?: boolean): void;
  getMachineState(name: string): HerdrMachineState | undefined;
  setMachineState(name: string, state: HerdrMachineState): void;
  setTerminalFrozen(address: string, frozen: boolean): void;
  getAttaches(address: string): readonly FakeHerdrAttachRecord[];
  close(): Promise<void>;
}

export type RpcOutcome =
  | { readonly ok: true; readonly result: unknown; readonly after?: () => void }
  | { readonly ok: false; readonly error: RpcErrorBody };

export interface FakeClientState {
  readonly socket: Socket;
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

type ParseRpcOutcome =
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

export function sendResizeFrame(client: FakeClientState, channel: number, cols: number, rows: number): void {
  if (!client.socket.destroyed) {
    client.socket.write(encodeHerdrFrame(channel, HERDR_FRAME_RESIZE, encodeHerdrResizePayload(cols, rows)));
  }
}

export function writeFakeHcRelay(
  port: number,
  targetDir?: string,
  filename = "hc",
): { readonly dir: string; readonly bin: string; readonly port: number } {
  const dir = targetDir ?? mkdtempSync(join(tmpdir(), "orca-fake-herdr-"));
  const bin = join(dir, filename);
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
  return { dir, bin, port };
}

export function writeDeferredFakeHcRelay(
  targetDir: string,
  filename = "hc",
): { readonly bin: string; readonly portFile: string } {
  const bin = join(targetDir, filename);
  const portFile = join(targetDir, `.${filename}.port`);
  const script = [
    "#!/usr/bin/env node",
    'const { existsSync, readFileSync, unwatchFile, watchFile } = require("node:fs");',
    'const { connect } = require("node:net");',
    `const portFile = ${JSON.stringify(portFile)};`,
    "const deadline = setTimeout(() => { unwatchFile(portFile); process.exit(1); }, 10_000);",
    "const finish = (code, socket) => { if (socket) socket.destroy(); process.exit(code); };",
    "const openPort = (port) => {",
    '  const socket = connect({ host: "127.0.0.1", port });',
    '  process.stdin.on("error", () => finish(0, socket));',
    '  process.stdout.on("error", () => finish(0, socket));',
    '  socket.on("error", () => finish(1, socket));',
    '  socket.on("close", () => process.exit(0));',
    "  process.stdin.pipe(socket);",
    "  socket.pipe(process.stdout);",
    "};",
    "const tryOpen = () => {",
    "  if (!existsSync(portFile)) return false;",
    '  const port = Number.parseInt(readFileSync(portFile, "utf8").trim(), 10);',
    "  if (!Number.isInteger(port)) return false;",
    "  unwatchFile(portFile);",
    "  clearTimeout(deadline);",
    "  if (port <= 0) process.exit(1);",
    "  openPort(port);",
    "  return true;",
    "};",
    "if (!tryOpen()) watchFile(portFile, { interval: 10 }, () => { tryOpen(); });",
    "",
  ].join("\n");
  writeFileSync(bin, script, { encoding: "utf8", mode: 0o755 });
  chmodSync(bin, 0o755);
  return { bin, portFile };
}

export function copyFakeHcRelay(sourceBin: string, dir: string, filename = "hc-relay"): string {
  const target = join(dir, filename);
  copyFileSync(sourceBin, target);
  chmodSync(target, 0o755);
  return target;
}
