import { rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import {
  FramedHelloResultSchema,
  HERDR_FRAME_AUTOMATIC_INPUT,
  HERDR_FRAME_CLOSE,
  HERDR_FRAME_DATA,
  HERDR_FRAME_RESIZE,
  HerdrFramedParser,
  decodeHerdrResizePayload,
  encodeHerdrFrame,
  encodeHerdrResizePayload,
  type HerdrDecodedFrame,
} from "../adapters/herdr-framed-protocol.ts";
import {
  errorFromThrown,
  isPromiseLike,
  parseRpcText,
  rpcErr,
  rpcOk,
  writeFakeHcRelay,
  writeRpcMessage,
  type FakeClientState,
  type FakeHerdrMachineSpec,
  type FakeHerdrServerHandle,
  type FakeHerdrServerOptions,
  type FakeHerdrTerminalSpec,
  type FakeRpcMethodHandler,
  type RpcOutcome,
  type RpcRequest,
} from "./fake-herdr-protocol.ts";
import { FakeHerdrState } from "./fake-herdr-state.ts";

export type {
  FakeHerdrMachineSpec,
  FakeHerdrServerHandle,
  FakeHerdrServerOptions,
  FakeHerdrTerminalSpec,
};

type EnableFramedFn = (client: FakeClientState, leftover: Buffer) => void;

function shouldEnableFramed(client: FakeClientState, method: string, outcome: RpcOutcome, allowFramed: boolean): boolean {
  if (client.framed || !allowFramed || method !== "hello" || !outcome.ok) return false;
  const parsed = FramedHelloResultSchema.safeParse(outcome.result);
  return parsed.success && parsed.data.framed === true;
}

function broadcastResize(
  clients: ReadonlySet<FakeClientState>,
  terminalId: string,
  cols: number,
  rows: number,
): void {
  const payload = encodeHerdrResizePayload(cols, rows);
  for (const client of clients) {
    if (client.socket.destroyed) continue;
    for (const [channel, binding] of client.attaches.entries()) {
      if (binding.terminalId === terminalId && binding.resizeNotifications) {
        client.socket.write(encodeHerdrFrame(channel, HERDR_FRAME_RESIZE, payload));
      }
    }
  }
}

function handleAttachFrame(
  state: FakeHerdrState,
  options: FakeHerdrServerOptions,
  clients: ReadonlySet<FakeClientState>,
  client: FakeClientState,
  frame: HerdrDecodedFrame,
): void {
  const binding = client.attaches.get(frame.channel);
  if (binding === undefined) return;
  const { terminalId } = binding;
  if (frame.kind === HERDR_FRAME_DATA || frame.kind === HERDR_FRAME_AUTOMATIC_INPUT) {
    options.onAttachInput?.(terminalId, new Uint8Array(frame.payload));
    return;
  }
  if (frame.kind === HERDR_FRAME_RESIZE) {
    if (binding.observe) return;
    const dims = decodeHerdrResizePayload(frame.payload);
    if (dims !== null) {
      state.updateTerminalSize(terminalId, dims.cols, dims.rows);
      options.onAttachResize?.(terminalId, dims.cols, dims.rows);
      broadcastResize(clients, terminalId, dims.cols, dims.rows);
    }
    return;
  }
  if (frame.kind === HERDR_FRAME_CLOSE) {
    client.attaches.delete(frame.channel);
    if (!client.socket.destroyed) {
      client.socket.write(encodeHerdrFrame(frame.channel, HERDR_FRAME_CLOSE, Buffer.alloc(0)));
    }
  }
}

function finalizeRpc(
  state: FakeHerdrState,
  client: FakeClientState,
  req: RpcRequest,
  outcome: RpcOutcome,
  enableFramedMode: EnableFramedFn,
): void {
  writeRpcMessage(client, req.id, outcome);
  if (shouldEnableFramed(client, req.method, outcome, state.allowFramed)) {
    const leftover = client.lineBuffer;
    client.lineBuffer = Buffer.alloc(0);
    enableFramedMode(client, leftover);
  }
  if (outcome.ok && outcome.after !== undefined) outcome.after();
}

function invokeOverride(
  override: FakeRpcMethodHandler,
  params: unknown,
): { readonly sync: true; readonly outcome: RpcOutcome } | { readonly sync: false; readonly promise: PromiseLike<unknown> } {
  try {
    const returned = override(params);
    return isPromiseLike(returned) ? { sync: false, promise: returned } : { sync: true, outcome: rpcOk(returned) };
  } catch (err: unknown) {
    return { sync: true, outcome: { ok: false, error: errorFromThrown(err) } };
  }
}

function dispatchRpc(
  state: FakeHerdrState,
  client: FakeClientState,
  req: RpcRequest,
  enableFramedMode: EnableFramedFn,
): void {
  state.recordCall(req.method, req.params);
  const override = state.getHandler(req.method);
  if (override === undefined) {
    finalizeRpc(state, client, req, state.dispatchDefault(client, req.method, req.params), enableFramedMode);
    return;
  }
  const invocation = invokeOverride(override, req.params);
  if (invocation.sync) {
    finalizeRpc(state, client, req, invocation.outcome, enableFramedMode);
    return;
  }
  Promise.resolve(invocation.promise).then(
    (resolved) => { finalizeRpc(state, client, req, rpcOk(resolved), enableFramedMode); },
    (err: unknown) => { finalizeRpc(state, client, req, { ok: false, error: errorFromThrown(err) }, enableFramedMode); },
  );
}

function eventTerminalOf(event: unknown): string | null {
  if (typeof event !== "object" || event === null || !("terminal" in event)) return null;
  return typeof event.terminal === "string" ? event.terminal : null;
}

function createFramedParser(
  state: FakeHerdrState,
  options: FakeHerdrServerOptions,
  clients: ReadonlySet<FakeClientState>,
  client: FakeClientState,
  enableFramedMode: EnableFramedFn,
): HerdrFramedParser {
  const parser = new HerdrFramedParser({
    onHelloLine: () => undefined,
    onFrame: (frame) => {
      if (frame.channel === 0 && frame.kind === HERDR_FRAME_DATA) {
        const parsed = parseRpcText(frame.payload.toString("utf8"));
        if (!parsed.ok) {
          writeRpcMessage(client, null, rpcErr(-32700, `parse_error: ${parsed.reason}`));
          return;
        }
        dispatchRpc(state, client, parsed.request, enableFramedMode);
        return;
      }
      handleAttachFrame(state, options, clients, client, frame);
    },
    onProtocolError: () => {
      client.socket.destroy();
    },
  });
  // Advance past the initial hello line state already completed over newline JSON-RPC.
  parser.push(Buffer.from("\n", "utf8"));
  return parser;
}

function consumeLineChunk(
  state: FakeHerdrState,
  client: FakeClientState,
  chunk: Buffer,
  enableFramedMode: EnableFramedFn,
): void {
  client.lineBuffer = Buffer.concat([client.lineBuffer, chunk]);
  for (;;) {
    if (client.framed) return;
    const nlIndex = client.lineBuffer.indexOf(0x0a);
    if (nlIndex < 0) return;
    const line = client.lineBuffer.subarray(0, nlIndex).toString("utf8").trim();
    client.lineBuffer = Buffer.from(client.lineBuffer.subarray(nlIndex + 1));
    if (line.length === 0) continue;
    const parsed = parseRpcText(line);
    if (!parsed.ok) {
      writeRpcMessage(client, null, rpcErr(-32700, `parse_error: ${parsed.reason}`));
      continue;
    }
    dispatchRpc(state, client, parsed.request, enableFramedMode);
  }
}

function broadcastEvent(
  state: FakeHerdrState,
  clients: ReadonlySet<FakeClientState>,
  event: unknown,
): void {
  const sequenced = state.advanceEventSeq(event);
  const terminal = eventTerminalOf(sequenced);
  const line = `${JSON.stringify({ jsonrpc: "2.0", method: "event", params: sequenced })}\n`;
  for (const client of clients) {
    if (!client.subscribed || client.socket.destroyed) continue;
    if (client.subTerminal !== null && client.subTerminal !== terminal) continue;
    if (client.subChannel !== null) {
      client.socket.write(encodeHerdrFrame(client.subChannel, HERDR_FRAME_DATA, Buffer.from(line, "utf8")));
    } else {
      client.socket.write(line);
    }
  }
}

function broadcastScreenOutput(
  clients: ReadonlySet<FakeClientState>,
  terminalId: string,
  data: Uint8Array | string,
): void {
  const payload = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
  for (const client of clients) {
    if (client.socket.destroyed) continue;
    for (const [channel, binding] of client.attaches.entries()) {
      if (binding.terminalId === terminalId) {
        client.socket.write(encodeHerdrFrame(channel, HERDR_FRAME_DATA, payload));
      }
    }
  }
}

function createClientState(socket: Socket): FakeClientState {
  return {
    socket, attaches: new Map(), framed: false, lineBuffer: Buffer.alloc(0),
    frameParser: null, subscribed: false, subChannel: null, subTerminal: null, nextChannel: 1,
  };
}

function closeNetServer(server: Server): Promise<void> {
  return new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
}

async function listenAndWriteRelay(server: Server): Promise<{ readonly dir: string; readonly bin: string }> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
  });
  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    await closeNetServer(server);
    throw new Error("fake herdr-core did not bind a loopback TCP port");
  }
  try {
    return writeFakeHcRelay(addr.port);
  } catch (err: unknown) {
    await closeNetServer(server);
    throw err;
  }
}

export async function startFakeHerdrServer(
  options: FakeHerdrServerOptions = {},
): Promise<FakeHerdrServerHandle> {
  const clients = new Set<FakeClientState>();
  const state = new FakeHerdrState(options, {
    onResizeNotify: (terminalId, cols, rows) => { broadcastResize(clients, terminalId, cols, rows); },
  });
  const enableFramedMode: EnableFramedFn = (client, leftover) => {
    client.framed = true;
    client.frameParser = createFramedParser(state, options, clients, client, enableFramedMode);
    if (leftover.length > 0) client.frameParser.push(leftover);
  };
  const server = createServer((socket) => {
    const client = createClientState(socket);
    clients.add(client);
    socket.on("data", (chunk: Buffer) => {
      if (client.framed) client.frameParser?.push(chunk);
      else consumeLineChunk(state, client, chunk, enableFramedMode);
    });
    socket.on("error", () => { socket.destroy(); });
    socket.on("close", () => { clients.delete(client); });
  });
  const relay = await listenAndWriteRelay(server);
  const disconnectAll = (): void => {
    for (const client of [...clients]) client.socket.destroy();
    clients.clear();
  };
  let closePromise: Promise<void> | null = null;
  return {
    hcBin: relay.bin,
    emitEvent: (event) => { broadcastEvent(state, clients, event); },
    emitScreenOutput: (terminalId, data) => { broadcastScreenOutput(clients, terminalId, data); },
    disconnectAll,
    setHandler: (method, handler) => { state.setHandler(method, handler); },
    getCalls: () => state.getCalls(),
    close(): Promise<void> {
      closePromise ??= (async (): Promise<void> => {
        disconnectAll();
        await closeNetServer(server);
        rmSync(relay.dir, { recursive: true, force: true });
      })();
      return closePromise;
    },
  };
}
