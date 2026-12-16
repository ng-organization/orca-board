import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { createHerdrClient } from "./herdr-client.ts";
import { HerdrRpcError } from "./herdr-connection.ts";
import { HerdrFramedClient, type FramedTransportHandle } from "./herdr-framed-client.ts";
import {
  HERDR_FRAME_CLOSE,
  HERDR_FRAME_DATA,
  HERDR_FRAME_RESIZE,
  HerdrFramedParser,
  MAX_HERDR_FRAME_BYTES,
  encodeHerdrFrame,
  type HerdrDecodedFrame,
} from "./herdr-framed-protocol.ts";
import type { HerdrProcessScope } from "./herdr-process-scope.ts";
import { createNoopLogger } from "./logger.ts";

const RpcReqSchema = z.object({ id: z.number().int(), method: z.string() });

interface FakeFramedHarness {
  readonly client: HerdrFramedClient;
  readonly writes: Array<Buffer | string>;
  readonly outboundFrames: HerdrDecodedFrame[];
  readonly closeTransport: ReturnType<typeof vi.fn<() => Promise<void>>>;
  readonly onClientClose: ReturnType<typeof vi.fn<(reason: string) => void>>;
  emitStdout(chunk: Buffer | string): void;
  sendHelloOk(): void;
}

function createHarness(): FakeFramedHarness {
  const writes: Array<Buffer | string> = [];
  const outboundFrames: HerdrDecodedFrame[] = [];
  const outboundParser = new HerdrFramedParser({
    onHelloLine: () => undefined,
    onFrame: (frame) => { outboundFrames.push(frame); },
    onProtocolError: () => undefined,
  });
  const closeTransport = vi.fn<() => Promise<void>>(() => Promise.resolve());
  const onClientClose = vi.fn<(reason: string) => void>();
  const holder: { onStdout: ((chunk: Buffer) => void) | null } = { onStdout: null };

  const client = new HerdrFramedClient({
    openTransport: (cbs): FramedTransportHandle => {
      holder.onStdout = cbs.onStdout;
      return {
        write: (chunk) => {
          writes.push(chunk);
          outboundParser.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
        },
        close: closeTransport,
      };
    },
    createRpcError: (code, msg, data) => new HerdrRpcError(code, msg, data),
    assertMethodAllowed: () => undefined,
    logger: createNoopLogger(),
    onClose: onClientClose,
  });

  const emitStdout = (chunk: Buffer | string): void => {
    holder.onStdout?.(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  };

  return {
    client, writes, outboundFrames, closeTransport, onClientClose, emitStdout,
    sendHelloOk: () => { emitStdout('{"jsonrpc":"2.0","id":0,"result":{"framed":true}}\n'); },
  };
}

function createScopedRawTransportScope() {
  const transports: Array<{
    readonly outboundFrames: HerdrDecodedFrame[];
    emitStdout(chunk: Buffer | string): void;
    disconnect(reason: string): void;
  }> = [];
  let closed = false;
  const unsupported = (): never => { throw new Error("unexpected rpc connection"); };
  const scope: HerdrProcessScope = {
    openConnection: unsupported,
    openDispatchConnection: unsupported,
    openRawTransport: (opts, cbs) => {
      if (opts.bin.length === 0) throw new Error("missing bin");
      const outboundFrames: HerdrDecodedFrame[] = [];
      const parser = new HerdrFramedParser({
        onHelloLine: () => undefined,
        onFrame: (frame) => { outboundFrames.push(frame); },
        onProtocolError: () => undefined,
      });
      transports.push({
        outboundFrames,
        emitStdout: (chunk) => { cbs.onStdout(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk); },
        disconnect: (reason) => { cbs.onDisconnect(reason); },
      });
      return {
        write: (chunk) => { parser.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk); },
        close: () => Promise.resolve(),
      };
    },
    isClosed: () => closed,
    close: () => { closed = true; return Promise.resolve(); },
  };
  return { scope, transports };
}

afterEach(() => {
  vi.useRealTimers();
});

it("review #1a: closes transport when hello handshake is rejected or malformed", async () => {
  const rejected = createHarness();
  const pendingRejected = rejected.client.attachObserve({ terminal: "t1" });
  rejected.emitStdout('{"jsonrpc":"2.0","id":0,"result":{"framed":false}}\n');
  await expect(pendingRejected).rejects.toThrow(/framed/u);
  expect(rejected.closeTransport).toHaveBeenCalledTimes(1);
  expect(rejected.onClientClose).toHaveBeenCalledTimes(1);

  const malformed = createHarness();
  const pendingMalformed = malformed.client.attachObserve({ terminal: "t1" });
  malformed.emitStdout("not-json\n");
  await expect(pendingMalformed).rejects.toThrow();
  expect(malformed.closeTransport).toHaveBeenCalledTimes(1);
});

it("review #1b: closes transport and ends active streams on oversized-frame protocol error", async () => {
  const h = createHarness();
  h.sendHelloOk();
  const attachPromise = h.client.attachObserve({ terminal: "t1" });
  await Promise.resolve();
  h.emitStdout(
    encodeHerdrFrame(
      0, HERDR_FRAME_DATA,
      Buffer.from('{"jsonrpc":"2.0","id":1,"result":{"channel":1,"terminal":{"address":"t1","cols":100,"rows":30,"state":"live"}}}', "utf8"),
    ),
  );
  const session = await attachPromise;
  const closeReasons: string[] = [];
  session.bind({ onData: () => undefined, onResize: () => undefined, onClose: (reason) => { closeReasons.push(reason); } });

  const badHeader = Buffer.alloc(9);
  badHeader.writeUInt32LE(1, 0);
  badHeader.writeUInt8(HERDR_FRAME_DATA, 4);
  badHeader.writeUInt32LE(MAX_HERDR_FRAME_BYTES + 1, 5);
  h.emitStdout(badHeader);

  expect(closeReasons).toEqual(["disconnected"]);
  expect(h.client.isClosed()).toBe(true);
  expect(h.closeTransport).toHaveBeenCalledTimes(1);
  expect(h.onClientClose).toHaveBeenCalledTimes(1);
});

it("review #2: times out stalled hello handshake, closes transport, and notifies onClose", async () => {
  vi.useFakeTimers();
  const h = createHarness();
  const settled = h.client.attachObserve({ terminal: "t1" }).then(() => "ok", (err: unknown) => err);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await settled).toBeInstanceOf(Error);
  expect(h.client.isClosed()).toBe(true);
  expect(h.closeTransport).toHaveBeenCalledTimes(1);
  expect(h.onClientClose).toHaveBeenCalledTimes(1);
});

it("review #3: tears down framed transport on attach timeout or invalid reply, but keeps it open on normal RPC errors", async () => {
  vi.useFakeTimers();
  const timedOut = createHarness();
  timedOut.sendHelloOk();
  const pendingTimeout = timedOut.client.attachObserve({ terminal: "t1" }).then(() => "ok", (err: unknown) => err);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await pendingTimeout).toBeInstanceOf(Error);
  expect(timedOut.client.isClosed()).toBe(true);
  expect(timedOut.closeTransport).toHaveBeenCalledTimes(1);

  const badReply = createHarness();
  badReply.sendHelloOk();
  const pendingBad = badReply.client.attachObserve({ terminal: "t1" });
  await Promise.resolve();
  badReply.emitStdout(
    encodeHerdrFrame(0, HERDR_FRAME_DATA, Buffer.from('{"jsonrpc":"2.0","id":1,"result":{"channel":7,"terminal":"corrupt"}}', "utf8")),
  );
  await expect(pendingBad).rejects.toThrow(/Invalid herdr framed RPC result/u);
  expect(badReply.client.isClosed()).toBe(true);
  expect(badReply.closeTransport).toHaveBeenCalledTimes(1);

  const notFound = createHarness();
  notFound.sendHelloOk();
  const pendingNotFound = notFound.client.attachObserve({ terminal: "t404" });
  await Promise.resolve();
  notFound.emitStdout(
    encodeHerdrFrame(0, HERDR_FRAME_DATA, Buffer.from('{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"no terminal","data":{"kind":"not_found"}}}', "utf8")),
  );
  await expect(pendingNotFound).rejects.toBeInstanceOf(HerdrRpcError);
  expect(notFound.client.isClosed()).toBe(false);
  expect(notFound.closeTransport).toHaveBeenCalledTimes(0);
});

it("keeps observe sessions without sendResize, rejects unpaired attach dims, and returns terminal state and size from pingTerminal", async () => {
  const h = createHarness();
  h.sendHelloOk();
  await expect(h.client.attach({ terminal: "t1", cols: 80 })).rejects.toThrow(/together/u);

  const observePending = h.client.attachObserve({ terminal: "t1" });
  await Promise.resolve();
  h.emitStdout(
    encodeHerdrFrame(0, HERDR_FRAME_DATA, Buffer.from('{"jsonrpc":"2.0","id":1,"result":{"channel":2,"terminal":{"address":"t1","cols":113,"rows":37,"state":"live"}}}', "utf8")),
  );
  const observeSession = await observePending;
  expect("sendResize" in observeSession).toBe(false);

  const pingPending = h.client.pingTerminal("t1");
  await Promise.resolve();
  h.emitStdout(
    encodeHerdrFrame(0, HERDR_FRAME_DATA, Buffer.from('{"jsonrpc":"2.0","id":2,"result":{"address":"t1","cols":113,"rows":37,"state":"finished"}}', "utf8")),
  );
  await expect(pingPending).resolves.toEqual({ cols: 113, rows: 37, state: "finished" });
});

it("isolates pingTerminal timeout and malformed reply without closing shared client, and throws on sendResize after session or client close", async () => {
  vi.useFakeTimers();
  const h = createHarness();
  h.sendHelloOk();

  const attach1 = h.client.attach({ terminal: "t1", cols: 42, rows: 30 });
  await Promise.resolve();
  h.emitStdout(encodeHerdrFrame(0, HERDR_FRAME_DATA, Buffer.from('{"jsonrpc":"2.0","id":1,"result":{"channel":3,"terminal":{"address":"t1","cols":42,"rows":30,"state":"live"}}}', "utf8")));
  const session1 = await attach1;
  const received: string[] = [];
  const closed1: string[] = [];
  session1.bind({
    onData: (buf) => { received.push(buf.toString("utf8")); },
    onResize: () => undefined,
    onClose: (reason) => { closed1.push(reason); },
  });

  const malformedPing = h.client.pingTerminal("t2");
  await Promise.resolve();
  h.emitStdout(encodeHerdrFrame(0, HERDR_FRAME_DATA, Buffer.from('{"jsonrpc":"2.0","id":2,"result":{"cols":"bad"}}', "utf8")));
  await expect(malformedPing).rejects.toThrow(/Invalid herdr framed RPC result/u);

  const timedOutPing = h.client.pingTerminal("t2").then(() => "ok", (err: unknown) => err);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await timedOutPing).toBeInstanceOf(Error);

  expect(h.client.isClosed()).toBe(false);
  expect(h.closeTransport).toHaveBeenCalledTimes(0);
  expect(closed1).toEqual([]);
  h.emitStdout(encodeHerdrFrame(3, HERDR_FRAME_DATA, Buffer.from("still-alive", "utf8")));
  expect(received).toEqual(["still-alive"]);
  session1.sendResize?.(64, 28);
  expect(h.outboundFrames.some((f) => f.channel === 3 && f.kind === HERDR_FRAME_RESIZE)).toBe(true);

  session1.close();
  expect(() => { session1.sendResize?.(70, 24); }).toThrow(/closed/u);

  const attach2 = h.client.attach({ terminal: "t2", cols: 50, rows: 20 });
  await Promise.resolve();
  h.emitStdout(encodeHerdrFrame(0, HERDR_FRAME_DATA, Buffer.from('{"jsonrpc":"2.0","id":4,"result":{"channel":4,"terminal":{"address":"t2","cols":50,"rows":20,"state":"live"}}}', "utf8")));
  const session2 = await attach2;
  session2.bind({ onData: () => undefined, onResize: () => undefined, onClose: () => undefined });
  h.emitStdout(encodeHerdrFrame(4, HERDR_FRAME_CLOSE, Buffer.from('{"reason":"exited"}', "utf8")));
  expect(() => { session2.sendResize?.(60, 20); }).toThrow(/closed/u);

  const attach3 = h.client.attach({ terminal: "t3", cols: 50, rows: 20 });
  await Promise.resolve();
  h.emitStdout(encodeHerdrFrame(0, HERDR_FRAME_DATA, Buffer.from('{"jsonrpc":"2.0","id":5,"result":{"channel":5,"terminal":{"address":"t3","cols":50,"rows":20,"state":"live"}}}', "utf8")));
  const session3 = await attach3;
  await h.client.close();
  expect(() => { session3.sendResize?.(60, 20); }).toThrow(/closed/u);
});

it("binds syncFramedTerminal strictly to the HerdrFramedClient that created the session and refuses to cross over to a replacement connection", async () => {
  const { scope, transports } = createScopedRawTransportScope();
  const client = createHerdrClient({
    bin: "fake-hc", reconnectInitialMs: 50, reconnectMaxMs: 200, heartbeatTimeoutMs: 10_000,
    logger: createNoopLogger(), processScope: scope,
  });
  try {
    const attach1 = client.attachTerminal?.({ terminal: "t1", cols: 42, rows: 30 });
    expect(transports).toHaveLength(1);
    const t0 = transports[0];
    t0?.emitStdout('{"jsonrpc":"2.0","id":0,"result":{"framed":true}}\n');
    await Promise.resolve();
    const req1 = parseJson((t0?.outboundFrames[0]?.payload ?? Buffer.alloc(0)).toString("utf8"), RpcReqSchema);
    t0?.emitStdout(encodeHerdrFrame(0, HERDR_FRAME_DATA, Buffer.from(JSON.stringify({
      jsonrpc: "2.0", id: req1.id, result: { channel: 1, terminal: { address: "t1", cols: 42, rows: 30, state: "live" } },
    }), "utf8")));
    const session1 = await attach1;
    expect(session1).toBeDefined();

    const sync1 = client.syncFramedTerminal?.("t1", session1);
    await Promise.resolve();
    const pingReq1 = parseJson((t0?.outboundFrames[1]?.payload ?? Buffer.alloc(0)).toString("utf8"), RpcReqSchema);
    expect(pingReq1.method).toBe("terminal.get");
    t0?.emitStdout(encodeHerdrFrame(0, HERDR_FRAME_DATA, Buffer.from(JSON.stringify({
      jsonrpc: "2.0", id: pingReq1.id, result: { address: "t1", cols: 64, rows: 28, state: "live" },
    }), "utf8")));
    await expect(sync1).resolves.toEqual({ cols: 64, rows: 28, state: "live" });

    t0?.disconnect("transport_lost");
    const attach2 = client.attachTerminal?.({ terminal: "t2", cols: 80, rows: 24 });
    expect(transports).toHaveLength(2);
    const t1 = transports[1];
    t1?.emitStdout('{"jsonrpc":"2.0","id":0,"result":{"framed":true}}\n');
    await Promise.resolve();
    const req2 = parseJson((t1?.outboundFrames[0]?.payload ?? Buffer.alloc(0)).toString("utf8"), RpcReqSchema);
    t1?.emitStdout(encodeHerdrFrame(0, HERDR_FRAME_DATA, Buffer.from(JSON.stringify({
      jsonrpc: "2.0", id: req2.id, result: { channel: 1, terminal: { address: "t2", cols: 80, rows: 24, state: "live" } },
    }), "utf8")));
    const session2 = await attach2;

    const framesBeforeStaleSync = t1?.outboundFrames.length ?? 0;
    await expect(client.syncFramedTerminal?.("t1", session1)).rejects.toThrow(/closed/u);
    expect(t1?.outboundFrames).toHaveLength(framesBeforeStaleSync);

    const sync2 = client.syncFramedTerminal?.("t2", session2);
    await Promise.resolve();
    const pingReq2 = parseJson((t1?.outboundFrames[1]?.payload ?? Buffer.alloc(0)).toString("utf8"), RpcReqSchema);
    t1?.emitStdout(encodeHerdrFrame(0, HERDR_FRAME_DATA, Buffer.from(JSON.stringify({
      jsonrpc: "2.0", id: pingReq2.id, result: { address: "t2", cols: 80, rows: 24, state: "live" },
    }), "utf8")));
    await expect(sync2).resolves.toEqual({ cols: 80, rows: 24, state: "live" });
  } finally {
    await client.close();
  }
});
