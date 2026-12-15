// #571 acceptance test fixture (#428-2 backend: device list, immediate stream disconnect on revoke, lastUsedAt).
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request, type ClientRequest, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTRACT_VERSION, CONTRACT_VERSION_HEADER, ConversationSessionIdSchema,
  CreatePairingOutputSchema, ListDevicesOutputSchema, RevokeDeviceOutputSchema, parseJson,
  type ExchangePairingOutput, type ListDevicesOutput, type RevokeDeviceOutput,
} from "@orca-board/contract";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import { fakeHcExecResult } from "./adapters/herdr-exec-test-fixture.ts";
import type {
  HerdrAttachSession, HerdrAttachStreamHandlers, HerdrClientHandlers, HerdrClientPort, HerdrTerminal,
} from "./adapters/herdr-types.ts";
import { createLocalFileSliceReader, type FileSliceReaderPort } from "./adapters/local-file-slice-reader.ts";
import { api, byCode, exchangeOk, type ApiResult, type TestClock } from "./device-pairing-test-fixture.ts";
import { API_PREFIX, startServer, type RunningServer } from "./index.ts";

export const STREAM_AGENT_ID = "m1:t1";
export const STREAM_TERMINAL_ID = "m1:t3";

const streamCleanups: Array<() => void | Promise<void>> = [];

export async function runDeviceRevokeCleanups(): Promise<void> {
  while (streamCleanups.length > 0) await streamCleanups.pop()?.();
}

export async function deviceApi(
  server: RunningServer,
  method: "GET" | "POST" | "DELETE",
  path: string,
  options: { readonly token?: string; readonly body?: unknown } = {},
): Promise<ApiResult> {
  if (method !== "DELETE") return api(server, method, path, options);
  const headers = new Headers({ [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION });
  if (options.token !== undefined) headers.set("authorization", `Bearer ${options.token}`);
  const res = await fetch(`${server.baseUrl}${API_PREFIX}${path}`, { method: "DELETE", headers });
  return { status: res.status, text: await res.text() };
}

function assertStatus200(result: ApiResult, label: string): string {
  if (result.status !== 200) {
    throw new Error(`${label} expected 200, got ${String(result.status)}: ${result.text}`);
  }
  return result.text;
}

export function listDevices(server: RunningServer, token?: string): Promise<ApiResult> {
  return deviceApi(server, "GET", "/devices", token !== undefined ? { token } : {});
}

export async function listDevicesOk(server: RunningServer, token: string = server.ownerToken): Promise<ListDevicesOutput> {
  return parseJson(assertStatus200(await listDevices(server, token), "devices.list"), ListDevicesOutputSchema);
}

export function revokeDevice(server: RunningServer, deviceId: string, token?: string): Promise<ApiResult> {
  const path = `/devices/${encodeURIComponent(deviceId)}`;
  return deviceApi(server, "DELETE", path, token !== undefined ? { token } : {});
}

export async function revokeDeviceOk(server: RunningServer, deviceId: string, token: string = server.ownerToken): Promise<RevokeDeviceOutput> {
  return parseJson(assertStatus200(await revokeDevice(server, deviceId, token), "devices.revoke"), RevokeDeviceOutputSchema);
}

export async function pairNamedDevice(server: RunningServer, clock: TestClock, deviceName: string): Promise<ExchangePairingOutput> {
  const createdRaw = assertStatus200(
    await deviceApi(server, "POST", "/pairing", { token: server.ownerToken, body: { deviceName } }),
    "pairing.create",
  );
  const created = parseJson(createdRaw, CreatePairingOutputSchema);
  return exchangeOk(server, clock, byCode(created.code));
}

export class SseProbe {
  status = 0;
  contentType = "";
  rawText = "";
  ended = false;
  endedAt: number | null = null;
  firstChunkAt: number | null = null;
  private readonly req: ClientRequest;
  private readonly decoder = new TextDecoder();
  private readonly listeners = new Set<() => void>();

  constructor(baseUrl: string, path: string, token: string) {
    const headers: Record<string, string> = {
      [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
      authorization: `Bearer ${token}`,
      accept: "text/event-stream",
    };
    this.req = request(`${baseUrl}${API_PREFIX}${path}`, { headers });
    this.req.on("response", (res: IncomingMessage) => { this.attachResponse(res); });
    this.req.on("error", () => { this.finish(); });
    this.req.end();
    streamCleanups.push(() => { this.close(); });
  }

  waitFor(pred: () => boolean, timeoutMs: number, label: string): Promise<void> {
    if (pred()) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const done = (err: Error | null): void => {
        clearTimeout(timer);
        this.listeners.delete(onUpdate);
        if (err === null) resolve(); else reject(err);
      };
      const onUpdate = (): void => { if (pred()) done(null); };
      const timer = setTimeout(() => {
        done(new Error(`SSE probe timeout (${label}): status=${String(this.status)} ended=${String(this.ended)}`));
      }, timeoutMs);
      this.listeners.add(onUpdate);
    });
  }

  close(): void { this.req.destroy(); }

  private attachResponse(res: IncomingMessage): void {
    this.status = res.statusCode ?? 0;
    this.contentType = res.headers["content-type"] ?? "";
    res.on("data", (chunk: Buffer) => {
      if (this.firstChunkAt === null) this.firstChunkAt = performance.now();
      this.rawText += this.decoder.decode(chunk, { stream: true });
      this.notify();
    });
    res.on("end", () => { this.finish(); });
    res.on("close", () => { this.finish(); });
    this.notify();
  }

  private finish(): void {
    if (!this.ended) { this.ended = true; this.endedAt = performance.now(); }
    this.notify();
  }

  private notify(): void { for (const listener of [...this.listeners]) listener(); }
}

interface ControlledAttach { handlers: HerdrAttachStreamHandlers | null; closed: boolean }

function buildStreamTerminals(workDir: string, createdMs: number): readonly HerdrTerminal[] {
  return [
    {
      address: "t1", name: "claude-stream", parent: null, labels: {}, argv: ["claude"],
      cwd: workDir, state: "live", created_ms: createdMs, title: "", turn: 1, reported: true,
      pid: process.pid, cols: 120, rows: 40,
      status: { state: "working", app: "claude-code", msg: "initial" }, status_ms: createdMs,
      foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: workDir },
    },
    {
      address: "t3", name: "shell-stream", parent: null, labels: {}, argv: ["zsh"],
      cwd: workDir, state: "live", created_ms: createdMs + 1, title: "zsh", turn: 0,
      reported: false, pid: process.pid + 1, cols: 120, rows: 40, status: null,
      foreground: { pid: process.pid + 2, name: "zsh", argv: ["zsh"], cwd: workDir },
    },
  ];
}

export interface StreamTestEnv {
  readonly server: RunningServer;
  readonly emitBoardChange: (msg: string) => Promise<void>;
  readonly appendConversationReply: (text: string) => Promise<void>;
  readonly pushTerminalScreen: (text: string) => void;
  readonly waitForConversationTailReady: (timeoutMs: number) => Promise<void>;
}

function createObservedReader(transcriptPath: string): {
  readonly reader: FileSliceReaderPort;
  readonly waitReady: (timeoutMs: number) => Promise<void>;
} {
  const inner = createLocalFileSliceReader();
  let initialized = false;
  const waiters = new Set<() => void>();
  const markReady = (): void => {
    if (initialized) return;
    initialized = true;
    for (const w of [...waiters]) w();
    waiters.clear();
  };
  const reader: FileSliceReaderPort = {
    statFile: (filePath) => inner.statFile(filePath),
    readRange: (filePath, offset, length) => inner.readRange(filePath, offset, length),
    readTail: async (filePath, maxBytes) => {
      const result = await inner.readTail(filePath, maxBytes);
      if (filePath === transcriptPath) markReady();
      return result;
    },
  };
  const waitReady = (timeoutMs: number): Promise<void> => {
    if (initialized) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const finish = (err: Error | null): void => {
        clearTimeout(timer);
        waiters.delete(onReady);
        if (err === null) resolve(); else reject(err);
      };
      const onReady = (): void => { finish(null); };
      const timer = setTimeout(() => { finish(new Error("conversation tail did not initialize")); }, timeoutMs);
      waiters.add(onReady);
    });
  };
  return { reader, waitReady };
}

function createStreamHerdrClient(workDir: string, createdMs: number): {
  readonly client: HerdrClientPort;
  readonly emitBoardChange: (msg: string) => Promise<void>;
  readonly pushTerminalScreen: (text: string) => void;
} {
  const terminals = buildStreamTerminals(workDir, createdMs);
  const attaches = new Set<ControlledAttach>();
  let handlersRef: HerdrClientHandlers | null = null;
  let seq = 1;

  const client: HerdrClientPort = {
    start: async (handlers) => {
      handlersRef = handlers;
      await handlers.onSnapshot({ source: "initial", seq, terminals, machines: [] });
    },
    listTerminals: () => Promise.resolve({ terminals: [...terminals], hidden_finished: 0, machines: [] }),
    listMachines: () => Promise.resolve([]),
    execOnMachine: () => Promise.resolve(fakeHcExecResult()),
    attachTerminalObserve: () => {
      const state: ControlledAttach = { handlers: null, closed: false };
      attaches.add(state);
      const session: HerdrAttachSession = {
        cols: 120, rows: 40, state: "live",
        bind: (h) => { state.handlers = h; },
        sendCredit: () => undefined,
        close: () => { state.closed = true; attaches.delete(state); },
      };
      return Promise.resolve(session);
    },
    isConnected: () => true,
    close: () => Promise.resolve(),
  };

  const emitBoardChange = async (msg: string): Promise<void> => {
    if (handlersRef === null) return;
    seq += 1;
    await handlersRef.onEvent({
      seq, type: "status", terminal: "t1",
      data: { status: { state: "working", app: "claude-code", msg }, reported: true, status_ms: createdMs + seq },
    });
  };
  const pushTerminalScreen = (text: string): void => {
    const buf = Buffer.from(text, "utf8");
    for (const attach of attaches) {
      if (!attach.closed && attach.handlers !== null) attach.handlers.onData(buf);
    }
  };
  return { client, emitBoardChange, pushTerminalScreen };
}

export async function bootStreamTestServer(clock: TestClock): Promise<StreamTestEnv> {
  const root = mkdtempSync(join(tmpdir(), "orca-revoke-571-"));
  streamCleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  const workDir = join(root, "work");
  const orcaHome = join(root, "orca-home");
  mkdirSync(workDir, { recursive: true });
  const transcriptPath = join(root, "sess-571.jsonl");
  writeFileSync(transcriptPath, `${JSON.stringify({ type: "user", message: { content: "seed-571" } })}\n`, "utf8");

  const herdr = createStreamHerdrClient(workDir, clock.now().getTime());
  const observed = createObservedReader(transcriptPath);
  const sessionLocator: SessionLocatorPort = {
    locate: (target) => Promise.resolve(
      target.rootPid === process.pid
        ? {
            kind: "located",
            session: {
              provider: "claude_code",
              sessionId: ConversationSessionIdSchema.parse("sess-571"),
              filePath: transcriptPath, fullFilePath: null, fileExists: true,
            },
          }
        : { kind: "empty" },
    ),
  };

  const server = await startServer({
    configOptions: { env: { ORCA_HOME: orcaHome, ORCA_PORT: "0" }, homeDir: orcaHome },
    herdrClient: herdr.client, sessionLocator, localFileReader: observed.reader,
    boardDistDir: "", now: clock.now,
  });
  streamCleanups.push(() => server.stop());

  return {
    server,
    emitBoardChange: herdr.emitBoardChange,
    pushTerminalScreen: herdr.pushTerminalScreen,
    waitForConversationTailReady: observed.waitReady,
    appendConversationReply: async (text: string) => {
      appendFileSync(transcriptPath, `${JSON.stringify({ type: "user", message: { content: text } })}\n`, "utf8");
      await herdr.emitBoardChange(`conv:${text}`);
    },
  };
}
