import { renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { FramedHelloResultSchema, HERDR_FRAME_DATA, HerdrFramedParser, encodeHerdrFrame } from "../adapters/herdr-framed-protocol.ts";
import { FakeHerdrAttachManager } from "./fake-herdr-attach.ts";
import { startFakeHeartbeat } from "./fake-herdr-heartbeat.ts";
import {
  copyFakeHcRelay, errorFromThrown, isPromiseLike, parseRpcText, rpcErr, rpcOk,
  writeDeferredFakeHcRelay, writeFakeHcRelay, writeRpcMessage,
  type FakeClientState, type FakeHcRelayOptions, type FakeHerdrAttachRecord, type FakeHerdrMachineSpec, type FakeHerdrServerHandle,
  type FakeHerdrServerOptions, type FakeHerdrTerminalSpec, type FakeRpcMethodHandler, type RpcOutcome, type RpcRequest,
} from "./fake-herdr-protocol.ts";
import { FakeHerdrState } from "./fake-herdr-state.ts";
import { FakeHerdrLabelCore, wireTerminalToSpec } from "./fake-herdr-wire.ts";

export { FakeHerdrLabelCore, wireTerminalToSpec, writeDeferredFakeHcRelay, writeFakeHcRelay };
export type {
  FakeHcRelayOptions, FakeHerdrAttachRecord, FakeHerdrMachineSpec, FakeHerdrServerHandle, FakeHerdrServerOptions, FakeHerdrTerminalSpec,
};

export type StartFakeHerdrServerOptions = FakeHerdrServerOptions & { readonly heartbeatIntervalMs?: number };

type EnableFramedFn = (client: FakeClientState, leftover: Buffer) => void;

function shouldEnableFramed(client: FakeClientState, method: string, outcome: RpcOutcome, allowFramed: boolean): boolean {
  if (client.framed || !allowFramed || method !== "hello" || !outcome.ok) return false;
  const parsed = FramedHelloResultSchema.safeParse(outcome.result);
  return parsed.success && parsed.data.framed === true;
}

function finalizeRpc(
  state: FakeHerdrState, options: FakeHerdrServerOptions, client: FakeClientState,
  req: RpcRequest, outcome: RpcOutcome, enableFramedMode: EnableFramedFn,
): void {
  writeRpcMessage(client, req.id, outcome);
  if (shouldEnableFramed(client, req.method, outcome, state.allowFramed)) {
    const leftover = client.lineBuffer;
    client.lineBuffer = Buffer.alloc(0);
    enableFramedMode(client, leftover);
  }
  if (outcome.ok && outcome.after !== undefined) outcome.after();
  options.onProtocolStep?.();
}

function invokeOverride(
  override: FakeRpcMethodHandler, params: unknown,
): { readonly sync: true; readonly outcome: RpcOutcome } | { readonly sync: false; readonly promise: PromiseLike<unknown> } {
  try {
    const returned = override(params);
    return isPromiseLike(returned) ? { sync: false, promise: returned } : { sync: true, outcome: rpcOk(returned) };
  } catch (err: unknown) {
    return { sync: true, outcome: { ok: false, error: errorFromThrown(err) } };
  }
}

function dispatchRpc(
  state: FakeHerdrState, options: FakeHerdrServerOptions, client: FakeClientState,
  req: RpcRequest, enableFramedMode: EnableFramedFn,
): void {
  state.recordCall(req.method, req.params);
  const override = state.getHandler(req.method);
  if (override === undefined) {
    finalizeRpc(state, options, client, req, state.dispatchDefault(client, req.method, req.params), enableFramedMode);
    return;
  }
  const invocation = invokeOverride(override, req.params);
  if (invocation.sync) {
    finalizeRpc(state, options, client, req, invocation.outcome, enableFramedMode);
    return;
  }
  Promise.resolve(invocation.promise).then(
    (resolved) => { finalizeRpc(state, options, client, req, rpcOk(resolved), enableFramedMode); },
    (err: unknown) => { finalizeRpc(state, options, client, req, { ok: false, error: errorFromThrown(err) }, enableFramedMode); },
  );
}

function eventTerminalOf(event: unknown): string | null {
  if (typeof event !== "object" || event === null || !("terminal" in event)) return null;
  return typeof event.terminal === "string" ? event.terminal : null;
}

function createFramedParser(
  state: FakeHerdrState, attachManager: FakeHerdrAttachManager, options: FakeHerdrServerOptions,
  client: FakeClientState, enableFramedMode: EnableFramedFn,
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
        dispatchRpc(state, options, client, parsed.request, enableFramedMode);
        return;
      }
      attachManager.handleFrame(client, frame);
    },
    onProtocolError: () => { client.socket.destroy(); },
  });
  parser.push(Buffer.from("\n", "utf8"));
  return parser;
}

function consumeLineChunk(
  state: FakeHerdrState, options: FakeHerdrServerOptions, client: FakeClientState,
  chunk: Buffer, enableFramedMode: EnableFramedFn,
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
    dispatchRpc(state, options, client, parsed.request, enableFramedMode);
  }
}

function notifySubscriber(client: FakeClientState, method: string, params: unknown): void {
  const line = `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`;
  client.socket.write(client.subChannel === null ? line : encodeHerdrFrame(client.subChannel, HERDR_FRAME_DATA, Buffer.from(line, "utf8")));
}

/** Returns the event's sequence number, which later heartbeats carry. */
function broadcastEvent(
  state: FakeHerdrState, options: FakeHerdrServerOptions, clients: ReadonlySet<FakeClientState>, event: unknown,
): number | null {
  const sequenced = state.advanceEventSeq(event);
  const terminal = eventTerminalOf(sequenced);
  for (const client of clients) {
    if (!client.subscribed || client.socket.destroyed) continue;
    if (client.subTerminal !== null && client.subTerminal !== terminal) continue;
    notifySubscriber(client, "event", sequenced);
  }
  options.onProtocolStep?.();
  return typeof sequenced === "object" && sequenced !== null && "seq" in sequenced && typeof sequenced.seq === "number" ? sequenced.seq : null;
}

function createClientState(socket: Socket): FakeClientState {
  return {
    socket, framed: false, lineBuffer: Buffer.alloc(0),
    frameParser: null, subscribed: false, subChannel: null, subTerminal: null, nextChannel: 1,
  };
}

function closeNetServer(server: Server): Promise<void> {
  return new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
}

async function listenAndWriteRelay(
  server: Server,
  options: FakeHerdrServerOptions,
): Promise<{ readonly dir: string; readonly bin: string; readonly port: number }> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
  });
  if (options.unrefServer === true) server.unref();
  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    await closeNetServer(server);
    throw new Error("fake herdr-core did not bind a loopback TCP port");
  }
  let relay: { readonly dir: string; readonly bin: string; readonly port: number } | null = null;
  try {
    relay = writeFakeHcRelay(addr.port, undefined, "hc", options.relay);
    if (options.portFile !== undefined) {
      const tmp = `${options.portFile}.tmp`;
      writeFileSync(tmp, `${String(addr.port)}\n`, "utf8");
      renameSync(tmp, options.portFile);
    }
    return relay;
  } catch (err: unknown) {
    if (relay !== null) rmSync(relay.dir, { recursive: true, force: true });
    await closeNetServer(server);
    throw err;
  }
}

interface RuntimeContext {
  readonly options: FakeHerdrServerOptions;
  readonly clients: Set<FakeClientState>;
  readonly noConnWaiters: Set<() => void>;
  readonly state: FakeHerdrState;
  readonly attachManager: FakeHerdrAttachManager;
  readonly emit: (event: unknown) => void;
  readonly stopHeartbeat: () => void;
}

function wireServerConnections(ctx: RuntimeContext): Server {
  const flushWaiters = (): void => {
    if (ctx.clients.size > 0) return;
    for (const waiter of ctx.noConnWaiters) waiter();
    ctx.noConnWaiters.clear();
  };
  const enableFramedMode: EnableFramedFn = (client, leftover) => {
    client.framed = true;
    client.frameParser = createFramedParser(ctx.state, ctx.attachManager, ctx.options, client, enableFramedMode);
    if (leftover.length > 0) client.frameParser.push(leftover);
  };
  return createServer((socket) => {
    const client = createClientState(socket);
    ctx.clients.add(client);
    socket.on("data", (chunk: Buffer) => {
      if (client.framed) client.frameParser?.push(chunk);
      else consumeLineChunk(ctx.state, ctx.options, client, chunk, enableFramedMode);
    });
    socket.on("error", () => { socket.destroy(); });
    socket.on("close", () => {
      ctx.clients.delete(client);
      ctx.attachManager.onClientClosed(client);
      flushWaiters();
      ctx.options.onProtocolStep?.();
    });
  });
}

function buildServerHandle(
  ctx: RuntimeContext, server: Server, relay: { readonly dir: string; readonly bin: string; readonly port: number },
): FakeHerdrServerHandle {
  const disconnectAll = (): void => {
    for (const client of [...ctx.clients]) client.socket.destroy();
    ctx.clients.clear();
    for (const waiter of ctx.noConnWaiters) waiter();
    ctx.noConnWaiters.clear();
  };
  let closePromise: Promise<void> | null = null;
  return {
    hcBin: relay.bin,
    port: relay.port,
    writeRelayIn: (dir, filename) => copyFakeHcRelay(relay.bin, dir, filename),
    connectionCount: () => ctx.clients.size,
    waitForNoConnections: () => (
      ctx.clients.size === 0 ? Promise.resolve() : new Promise<void>((resolve) => { ctx.noConnWaiters.add(resolve); })
    ),
    emitEvent: ctx.emit,
    emitScreenOutput: (terminalId, data) => { ctx.attachManager.enqueueScreenOutput(terminalId, data); },
    disconnectAll,
    setHandler: (method, handler) => { ctx.state.setHandler(method, handler); },
    getCalls: () => ctx.state.getCalls(),
    readTerminalLabels: (address) => ctx.state.readTerminalLabels(address),
    readTerminalSize: (address) => ctx.state.readTerminalSize(address),
    replaceTerminals: (specs) => { ctx.state.replaceTerminals(specs); },
    upsertTerminal: (spec, emitCreated) => ctx.state.upsertTerminal(spec, emitCreated),
    patchTerminal: (address, patch) => ctx.state.patchTerminal(address, patch),
    setTerminalLabels: (address, labels, emitEvt) => { ctx.state.setTerminalLabels(address, labels, emitEvt); },
    resizeTerminal: (address, cols, rows) => { ctx.state.resizeTerminal(address, cols, rows); },
    exitTerminal: (address, exitCode) => { ctx.state.exitTerminal(address, exitCode); },
    removeTerminal: (address, emitRemoved) => { ctx.state.removeTerminal(address, emitRemoved); },
    getMachineState: (name) => ctx.state.getMachineState(name),
    setMachineState: (name, state) => { ctx.state.setMachineState(name, state); },
    setTerminalFrozen: (address, frozen) => { ctx.attachManager.setFrozen(address, frozen); },
    getAttaches: (address) => ctx.attachManager.getAttaches(address),
    close(): Promise<void> {
      closePromise ??= (async (): Promise<void> => {
        ctx.stopHeartbeat();
        disconnectAll();
        await closeNetServer(server);
        rmSync(relay.dir, { recursive: true, force: true });
      })();
      return closePromise;
    },
  };
}

export async function startFakeHerdrServer(
  options: StartFakeHerdrServerOptions = {},
): Promise<FakeHerdrServerHandle> {
  const clients = new Set<FakeClientState>();
  const noConnWaiters = new Set<() => void>();
  let attachRef: FakeHerdrAttachManager | null = null;
  let lastSeq = 0;
  const emit = (event: unknown): void => { lastSeq = broadcastEvent(state, options, clients, event) ?? lastSeq; };
  const state = new FakeHerdrState(options, {
    onEmitEvent: emit,
    onResizeBroadcast: (terminalId, cols, rows) => { attachRef?.broadcastResize(terminalId, cols, rows); },
  });
  const attachManager = new FakeHerdrAttachManager(options, {
    onTerminalResized: (terminalId, cols, rows, fromClientFrame) => { state.applyResize(terminalId, cols, rows, fromClientFrame); },
    onStep: () => { options.onProtocolStep?.(); },
  });
  attachRef = attachManager;
  state.bindAttachManager(attachManager);
  const stopHeartbeat = startFakeHeartbeat(() => {
    for (const client of clients) if (client.subscribed && !client.socket.destroyed) notifySubscriber(client, "heartbeat", { seq: lastSeq });
  }, options.heartbeatIntervalMs);
  const ctx: RuntimeContext = { options, clients, noConnWaiters, state, attachManager, emit, stopHeartbeat };
  const server = wireServerConnections(ctx);
  const relay = await listenAndWriteRelay(server, options);
  return buildServerHandle(ctx, server, relay);
}

export function attachFakeHerdrCleanup<T extends { stop(): Promise<void> }>(
  server: T,
  fakeHerdr: FakeHerdrServerHandle | null,
): T {
  if (fakeHerdr === null) return server;
  const origStop = server.stop.bind(server);
  let closed: Promise<void> | null = null;
  return Object.assign(server, {
    stop: async (): Promise<void> => {
      try {
        await origStop();
      } finally {
        closed ??= fakeHerdr.close();
        await closed;
      }
    },
  });
}
