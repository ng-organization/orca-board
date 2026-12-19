// #892 test-side view of the shared fake herdr-core in `./fake-herdr-server.ts`.
// The module is loaded with a dynamic import and checked at run time, so these tests typecheck and fail
// cleanly before it exists. The specs below name only the fields the #892 tests rely on:
// - terminal: `address` (also the terminal id used by emitScreenOutput / onAttachInput / onAttachResize),
//   `name`, `labels` (initial labels), `screen` (text that terminal.read returns), `cols` / `rows`;
// - machine: `name`, `state` (as machine.list reports it).
// A handler receives the request params; it returns the result (or a Promise of it) or throws an Error
// carrying `code` / `data` to answer with that JSON-RPC error.
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseJson } from "@orca-board/contract";
import { vi } from "vitest";
import { z } from "zod";
import { createHerdrClient } from "../adapters/herdr-client.ts";
import {
  openHerdrConnection, openHerdrDispatchConnection, type HerdrConnection, type HerdrNotification,
} from "../adapters/herdr-connection.ts";
import {
  HERDR_FRAME_DATA, HerdrFramedParser, encodeHerdrFrame, type HerdrDecodedFrame,
} from "../adapters/herdr-framed-protocol.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";

export interface FakeHerdrTerminalSpec {
  readonly address: string;
  readonly name?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly screen?: string;
  readonly cols?: number;
  readonly rows?: number;
}

export interface FakeHerdrMachineSpec {
  readonly name: string;
  readonly state?: "connecting" | "connected" | "needs_login" | "unreachable";
}

type FakeRpcMethodHandler = (params: unknown) => unknown;

export interface FakeHerdrServerOptions {
  readonly terminals?: readonly FakeHerdrTerminalSpec[];
  readonly machines?: readonly FakeHerdrMachineSpec[];
  readonly framed?: boolean;
  readonly handlers?: Readonly<Record<string, FakeRpcMethodHandler>>;
  readonly onAttachInput?: (terminalId: string, data: Uint8Array) => void;
  readonly onAttachResize?: (terminalId: string, cols: number, rows: number) => void;
}

export interface FakeHerdrServerHandle {
  readonly hcBin: string;
  emitEvent(event: unknown): void;
  emitScreenOutput(terminalId: string, data: Uint8Array | string): void;
  disconnectAll(): void;
  setHandler(method: string, handler: FakeRpcMethodHandler | undefined): void;
  getCalls(): readonly { readonly method: string; readonly params: unknown }[];
  close(): Promise<void>;
}

type StartFakeHerdrServer = (options?: FakeHerdrServerOptions) => Promise<unknown>;

export const ALPHA_TERMINAL: FakeHerdrTerminalSpec = {
  address: "t1", name: "alpha", labels: { team: "core" }, screen: "ALPHA-READY", cols: 80, rows: 24,
};
export const BETA_TERMINAL: FakeHerdrTerminalSpec = { address: "t2", name: "beta", cols: 80, rows: 24 };
export const REMOTE_MACHINE: FakeHerdrMachineSpec = { name: "m2", state: "connected" };
export const RPC_TIMEOUT_MS = 2_000;

const SERVER_MODULE_PATH = fileURLToPath(new URL("./fake-herdr-server.ts", import.meta.url));
const HANDLE_METHODS = ["emitEvent", "emitScreenOutput", "disconnectAll", "setHandler", "getCalls", "close"] as const;
const FAKE_HC_ENV: Readonly<Record<string, string | undefined>> = { PATH: process.env["PATH"] };

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null;
}

const StartSchema = z.custom<StartFakeHerdrServer>(
  (value) => typeof value === "function",
  "fake-herdr-server.ts must export a startFakeHerdrServer function",
);
const HandleSchema = z.custom<FakeHerdrServerHandle>(
  (value) => isRecord(value) && typeof value["hcBin"] === "string"
    && HANDLE_METHODS.every((name) => typeof value[name] === "function"),
  "startFakeHerdrServer must resolve to { hcBin, emitEvent, emitScreenOutput, disconnectAll, setHandler, getCalls, close }",
);

const liveServers = new Set<FakeHerdrServerHandle>();
const liveClosers = new Set<() => Promise<void>>();
const scratchDirs: string[] = [];

/** Starts the shared fake herdr-core; fails with a plain message while `fake-herdr-server.ts` is missing. */
export async function startFakeHerdrServerForTest(options: FakeHerdrServerOptions = {}): Promise<FakeHerdrServerHandle> {
  if (!existsSync(SERVER_MODULE_PATH)) {
    throw new Error("#892: apps/server/src/testing/fake-herdr-server.ts does not exist yet");
  }
  const loaded: unknown = await import(pathToFileURL(SERVER_MODULE_PATH).href);
  const start = StartSchema.parse(isRecord(loaded) ? loaded["startFakeHerdrServer"] : undefined);
  const server = HandleSchema.parse(await start(options));
  liveServers.add(server);
  return server;
}

/** Closes a server the test itself wants closed, so cleanup does not close it twice. */
export async function closeFakeHerdrServer(server: FakeHerdrServerHandle): Promise<void> {
  liveServers.delete(server);
  await server.close();
}

/** afterEach cleanup: closes connections, clients, servers and scratch dirs this file opened. */
export async function releaseFakeHerdrResources(): Promise<void> {
  const closers = [...liveClosers];
  liveClosers.clear();
  await Promise.all(closers.map((close) => close()));
  const servers = [...liveServers];
  liveServers.clear();
  await Promise.all(servers.map((server) => server.close()));
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/** Copies the hc entry somewhere that outlives `close()`, to check the listener itself is gone. */
export function copyHcEntry(hcBin: string): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-892-hc-copy-"));
  scratchDirs.push(dir);
  const target = join(dir, basename(hcBin));
  copyFileSync(hcBin, target);
  chmodSync(target, 0o755);
  return target;
}

export interface RecordedConnection {
  readonly conn: HerdrConnection;
  readonly notifications: HerdrNotification[];
  readonly closeReasons: string[];
}

/** `openHerdrConnection` (or the dispatch variant) on `bin`, recording notifications and close reasons. */
export function openRecordedConnection(bin: string, dispatch = false): RecordedConnection {
  const notifications: HerdrNotification[] = [];
  const closeReasons: string[] = [];
  const open = dispatch ? openHerdrDispatchConnection : openHerdrConnection;
  const conn = open({
    bin, label: "fake-herdr-892", env: FAKE_HC_ENV, logger: createNoopLogger(),
    onNotification: (notification) => { notifications.push(notification); },
    onClose: (reason) => { closeReasons.push(reason); },
  });
  liveClosers.add(() => conn.close());
  return { conn, notifications, closeReasons };
}

/** A real `HerdrClient` on `bin` (framed attach, machine.exec decoding), closed by cleanup. */
export function createTrackedHerdrClient(bin: string): HerdrClientPort {
  const client = createHerdrClient({
    bin, env: FAKE_HC_ENV, reconnectInitialMs: 50, reconnectMaxMs: 200, heartbeatTimeoutMs: 60_000,
    logger: createNoopLogger(),
  });
  liveClosers.add(() => client.close());
  return client;
}

const WireMessageSchema = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string(), data: z.unknown().optional() }).optional(),
});
export type WireMessage = z.infer<typeof WireMessageSchema>;

export function decodeWireMessage(text: string): WireMessage {
  return parseJson(text.trim(), WireMessageSchema);
}

export interface RawFramedSession {
  readonly helloLines: string[];
  readonly frames: HerdrDecodedFrame[];
  readonly closed: Promise<void>;
  isClosed(): boolean;
  sendLine(message: Readonly<Record<string, unknown>>): void;
  sendFrameRpc(id: number, method: string, params: Readonly<Record<string, unknown>>): void;
}

/** Spawns `bin connect` and speaks the raw protocol: one hello line, then 9-byte frames both ways. */
export function openRawFramedSession(bin: string): RawFramedSession {
  const child = spawn(bin, ["connect"], { stdio: ["pipe", "pipe", "pipe"], env: { ...FAKE_HC_ENV } });
  const helloLines: string[] = [];
  const frames: HerdrDecodedFrame[] = [];
  const { promise: closed, resolve: markClosed } = Promise.withResolvers<undefined>();
  let isChildClosed = false;
  const parser = new HerdrFramedParser({
    onHelloLine: (line) => { helloLines.push(line); },
    onFrame: (frame) => { frames.push(frame); },
    onProtocolError: (reason) => { helloLines.push(`protocol_error:${reason}`); },
  });
  child.stdout.on("data", (chunk: Buffer) => { parser.push(chunk); });
  child.stdin.on("error", () => { child.kill("SIGKILL"); });
  child.once("close", () => { isChildClosed = true; markClosed(undefined); });
  liveClosers.add(async () => {
    if (!isChildClosed) child.kill("SIGKILL");
    await closed;
  });
  return {
    helloLines, frames, closed,
    isClosed: () => isChildClosed,
    sendLine: (message) => { child.stdin.write(`${JSON.stringify(message)}\n`); },
    sendFrameRpc: (id, method, params) => {
      const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }), "utf8");
      child.stdin.write(encodeHerdrFrame(0, HERDR_FRAME_DATA, body));
    },
  };
}

/** Waits for the first DATA frame on `channel` matching `accept`, decoded as a JSON-RPC message. */
export function waitForFrameMessage(
  session: RawFramedSession,
  channel: number,
  accept: (message: WireMessage) => boolean,
): Promise<WireMessage> {
  return vi.waitFor(() => {
    const found = session.frames
      .filter((frame) => frame.channel === channel && frame.kind === HERDR_FRAME_DATA)
      .map((frame) => decodeWireMessage(frame.payload.toString("utf8")))
      .find(accept);
    if (found === undefined) throw new Error(`no matching DATA frame on channel ${String(channel)} yet`);
    return found;
  }, { timeout: RPC_TIMEOUT_MS });
}
