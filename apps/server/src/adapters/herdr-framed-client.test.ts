import { afterEach, expect, it, vi } from "vitest";
import { HerdrRpcError } from "./herdr-connection.ts";
import { HerdrFramedClient, type FramedTransportHandle } from "./herdr-framed-client.ts";
import { HERDR_FRAME_DATA, MAX_HERDR_FRAME_BYTES, encodeHerdrFrame } from "./herdr-framed-protocol.ts";
import { createNoopLogger } from "./logger.ts";

interface FakeFramedHarness {
  readonly client: HerdrFramedClient;
  readonly writes: Array<Buffer | string>;
  readonly closeTransport: ReturnType<typeof vi.fn<() => Promise<void>>>;
  readonly onClientClose: ReturnType<typeof vi.fn<(reason: string) => void>>;
  emitStdout(chunk: Buffer | string): void;
  sendHelloOk(): void;
}

function createHarness(): FakeFramedHarness {
  const writes: Array<Buffer | string> = [];
  const closeTransport = vi.fn<() => Promise<void>>(() => Promise.resolve());
  const onClientClose = vi.fn<(reason: string) => void>();
  const holder: { onStdout: ((chunk: Buffer) => void) | null } = { onStdout: null };

  const client = new HerdrFramedClient({
    openTransport: (cbs): FramedTransportHandle => {
      holder.onStdout = cbs.onStdout;
      return {
        write: (chunk) => { writes.push(chunk); },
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
    client,
    writes,
    closeTransport,
    onClientClose,
    emitStdout,
    sendHelloOk: () => {
      emitStdout('{"jsonrpc":"2.0","id":0,"result":{"framed":true}}\n');
    },
  };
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
      0,
      HERDR_FRAME_DATA,
      Buffer.from('{"jsonrpc":"2.0","id":1,"result":{"channel":1,"terminal":{"address":"t1","cols":100,"rows":30,"state":"live"}}}', "utf8"),
    ),
  );
  const session = await attachPromise;
  const closeReasons: string[] = [];
  session.bind({
    onData: () => undefined,
    onResize: () => undefined,
    onClose: (reason) => { closeReasons.push(reason); },
  });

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
  const attachPromise = h.client.attachObserve({ terminal: "t1" });
  const settled = attachPromise.then(() => "ok", (err: unknown) => err);

  await vi.advanceTimersByTimeAsync(10_000);
  const err = await settled;

  expect(err).toBeInstanceOf(Error);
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
    encodeHerdrFrame(
      0,
      HERDR_FRAME_DATA,
      Buffer.from('{"jsonrpc":"2.0","id":1,"result":{"channel":7,"terminal":"corrupt"}}', "utf8"),
    ),
  );
  await expect(pendingBad).rejects.toThrow(/Invalid herdr framed RPC result/u);
  expect(badReply.client.isClosed()).toBe(true);
  expect(badReply.closeTransport).toHaveBeenCalledTimes(1);

  const notFound = createHarness();
  notFound.sendHelloOk();
  const pendingNotFound = notFound.client.attachObserve({ terminal: "t404" });
  await Promise.resolve();
  notFound.emitStdout(
    encodeHerdrFrame(
      0,
      HERDR_FRAME_DATA,
      Buffer.from('{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"no terminal","data":{"kind":"not_found"}}}', "utf8"),
    ),
  );
  await expect(pendingNotFound).rejects.toBeInstanceOf(HerdrRpcError);
  expect(notFound.client.isClosed()).toBe(false);
  expect(notFound.closeTransport).toHaveBeenCalledTimes(0);
});

it("keeps observe sessions without sendResize, rejects unpaired attach dims, and pings terminals on channel 0", async () => {
  const h = createHarness();
  h.sendHelloOk();

  await expect(h.client.attach({ terminal: "t1", cols: 80 })).rejects.toThrow(/together/u);

  const observePending = h.client.attachObserve({ terminal: "t1" });
  await Promise.resolve();
  h.emitStdout(
    encodeHerdrFrame(
      0,
      HERDR_FRAME_DATA,
      Buffer.from('{"jsonrpc":"2.0","id":1,"result":{"channel":2,"terminal":{"address":"t1","cols":113,"rows":37,"state":"live"}}}', "utf8"),
    ),
  );
  const observeSession = await observePending;
  expect("sendResize" in observeSession).toBe(false);

  const pingPending = h.client.pingTerminal("t1");
  await Promise.resolve();
  h.emitStdout(
    encodeHerdrFrame(
      0,
      HERDR_FRAME_DATA,
      Buffer.from('{"jsonrpc":"2.0","id":2,"result":{"address":"t1","cols":113,"rows":37}}', "utf8"),
    ),
  );
  await expect(pingPending).resolves.toBeUndefined();
});
