// #892 acceptance, criteria 1 and 3: the shared fake herdr-core reached through its generated hc entry.
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { HerdrRpcError, type HerdrNotification } from "../adapters/herdr-connection.ts";
import { FramedHelloResultSchema } from "../adapters/herdr-framed-protocol.ts";
import {
  HerdrHelloResultSchema, HerdrListResultSchema, HerdrMachineListResultSchema, HerdrReadResultSchema,
  HerdrSubscribeResultSchema,
} from "../adapters/herdr-types.ts";
import {
  ALPHA_TERMINAL, BETA_TERMINAL, RPC_TIMEOUT_MS, closeFakeHerdrServer, copyHcEntry, decodeWireMessage,
  openRawFramedSession, openRecordedConnection, releaseFakeHerdrResources, startFakeHerdrServerForTest,
  waitForFrameMessage, type FakeHerdrServerHandle, type RawFramedSession, type RecordedConnection,
} from "./fake-herdr-server-contract-test-fixture.ts";

afterEach(async () => {
  await releaseFakeHerdrResources();
});

const TITLE_EVENT = { seq: 41, type: "title", terminal: "t1", data: { title: "fresh title" } };
const AFTER_RECONNECT_EVENT = { seq: 42, type: "title", terminal: "t2", data: { title: "after reconnect" } };
const neverAnswer = (): Promise<never> => new Promise<never>(() => undefined);

function pushedEventParams(notifications: readonly HerdrNotification[]): unknown[] {
  return notifications.filter((notification) => notification.method === "event").map((notification) => notification.params);
}

async function subscribeOverLines(server: FakeHerdrServerHandle, event: typeof TITLE_EVENT): Promise<RecordedConnection> {
  const recorded = openRecordedConnection(server.hcBin);
  const hello = await recorded.conn.call("hello", {}, HerdrHelloResultSchema, RPC_TIMEOUT_MS);
  expect(hello.core.id.length).toBeGreaterThan(0);
  const subscribed = await recorded.conn.call("events.subscribe", {}, HerdrSubscribeResultSchema, RPC_TIMEOUT_MS);
  expect(subscribed.terminals.map((terminal) => terminal.address)).toEqual(["t1", "t2"]);
  server.emitEvent(event);
  await vi.waitFor(() => {
    expect(pushedEventParams(recorded.notifications)).toContainEqual(
      expect.objectContaining({ type: event.type, terminal: event.terminal, data: event.data }),
    );
  }, { timeout: RPC_TIMEOUT_MS });
  return recorded;
}

it.each([false, true])(
  "AC1: openHerdrConnection on the fake hc entry (framed: %s) runs hello, events.subscribe and a pushed event, then reconnects after disconnectAll",
  async (framed) => {
    const server = await startFakeHerdrServerForTest({ framed, terminals: [ALPHA_TERMINAL, BETA_TERMINAL] });
    const first = await subscribeOverLines(server, TITLE_EVENT);

    server.disconnectAll();
    await vi.waitFor(() => {
      expect(first.conn.isClosed()).toBe(true);
      expect(first.closeReasons).toHaveLength(1);
    }, { timeout: RPC_TIMEOUT_MS });

    const second = await subscribeOverLines(server, AFTER_RECONNECT_EVENT);
    expect(second.conn.isClosed()).toBe(false);
  },
);

async function subscribeOverFrames(bin: string): Promise<{ readonly session: RawFramedSession; readonly channel: number }> {
  const session = openRawFramedSession(bin);
  session.sendLine({ jsonrpc: "2.0", id: 0, method: "hello", params: { framed: true } });
  const helloLine = await vi.waitFor(() => {
    const line = session.helloLines[0];
    if (line === undefined) throw new Error("no hello line yet");
    return line;
  }, { timeout: RPC_TIMEOUT_MS });
  expect(FramedHelloResultSchema.parse(decodeWireMessage(helloLine).result).framed).toBe(true);
  session.sendFrameRpc(1, "events.subscribe", {});
  const reply = await waitForFrameMessage(session, 0, (message) => message.id === 1);
  const subscribed = HerdrSubscribeResultSchema.parse(reply.result);
  expect(subscribed.channel).toBeGreaterThan(0);
  return { session, channel: subscribed.channel ?? 0 };
}

it("AC1: with framed: true the fake hc entry switches to 9-byte frames after hello {framed: true}, pushes events as DATA frames on the subscribe channel, and accepts a new link after disconnectAll", async () => {
  const server = await startFakeHerdrServerForTest({ framed: true, terminals: [ALPHA_TERMINAL, BETA_TERMINAL] });
  const first = await subscribeOverFrames(server.hcBin);
  server.emitEvent(TITLE_EVENT);
  const pushed = await waitForFrameMessage(first.session, first.channel, (message) => message.method === "event");
  expect(pushed.params).toMatchObject({ type: "title", terminal: "t1", data: { title: "fresh title" } });

  server.disconnectAll();
  await first.session.closed;
  expect(first.session.isClosed()).toBe(true);

  const second = await subscribeOverFrames(server.hcBin);
  server.emitEvent(AFTER_RECONNECT_EVENT);
  const again = await waitForFrameMessage(second.session, second.channel, (message) => message.method === "event");
  expect(again.params).toMatchObject({ type: "title", terminal: "t2", data: { title: "after reconnect" } });
});

it("AC3: setHandler injects a -32001 error so the call fails at once, clearing it restores the default reply, and getCalls records both calls", async () => {
  const server = await startFakeHerdrServerForTest({ terminals: [ALPHA_TERMINAL, BETA_TERMINAL] });
  const { conn } = openRecordedConnection(server.hcBin);
  server.setHandler("terminal.read", () => {
    throw Object.assign(new Error("injected terminal.read failure"), { code: -32001, data: { kind: "injected" } });
  });

  const failed = conn.call("terminal.read", { terminal: "t1" }, HerdrReadResultSchema, RPC_TIMEOUT_MS);
  await expect(failed).rejects.toBeInstanceOf(HerdrRpcError);
  await expect(failed).rejects.toMatchObject({ code: -32001, data: { kind: "injected" } });

  server.setHandler("terminal.read", undefined);
  const read = await conn.call("terminal.read", { terminal: "t1", lines: 5 }, HerdrReadResultSchema, RPC_TIMEOUT_MS);
  expect(read.text).toContain("ALPHA-READY");
  expect(server.getCalls().filter((call) => call.method === "terminal.read")).toEqual([
    expect.objectContaining({ method: "terminal.read", params: { terminal: "t1" } }),
    expect.objectContaining({ method: "terminal.read", params: { terminal: "t1", lines: 5 } }),
  ]);
});

it("AC3: handlers given at start override results, a handler that never answers makes the call time out, and disconnectAll fails a pending call at once", async () => {
  const server = await startFakeHerdrServerForTest({
    terminals: [ALPHA_TERMINAL],
    handlers: {
      "terminal.list": () => ({ terminals: [], hidden_finished: 7, machines: [] }),
      "machine.list": neverAnswer,
    },
  });
  const { conn } = openRecordedConnection(server.hcBin);
  const listed = await conn.call("terminal.list", { all: true }, HerdrListResultSchema, RPC_TIMEOUT_MS);
  expect(listed).toEqual({ terminals: [], hidden_finished: 7, machines: [] });
  await expect(conn.call("machine.list", {}, HerdrMachineListResultSchema, 300)).rejects.toThrow(/timeout/u);

  const other = openRecordedConnection(server.hcBin);
  const pending = other.conn.call("machine.list", {}, HerdrMachineListResultSchema, 4_000);
  await vi.waitFor(() => {
    expect(server.getCalls().filter((call) => call.method === "machine.list")).toHaveLength(2);
  }, { timeout: RPC_TIMEOUT_MS });
  server.disconnectAll();
  await expect(pending).rejects.toThrow(/closed/u);
});

it("AC3: close() deletes the hc entry and its temp dir, ends open links, and neither the entry nor a copy of it reaches the server afterwards", async () => {
  const server = await startFakeHerdrServerForTest({ terminals: [ALPHA_TERMINAL], handlers: { "terminal.list": neverAnswer } });
  const live = openRecordedConnection(server.hcBin);
  await live.conn.call("hello", {}, HerdrHelloResultSchema, RPC_TIMEOUT_MS);
  const pending = live.conn.call("terminal.list", { all: true }, HerdrListResultSchema, 4_000);
  const copied = copyHcEntry(server.hcBin);

  await closeFakeHerdrServer(server);
  expect(existsSync(server.hcBin)).toBe(false);
  expect(existsSync(dirname(server.hcBin))).toBe(false);
  await expect(pending).rejects.toThrow(/closed/u);
  await vi.waitFor(() => {
    expect(live.conn.isClosed()).toBe(true);
  }, { timeout: RPC_TIMEOUT_MS });

  const viaEntry = openRecordedConnection(server.hcBin);
  await expect(viaEntry.conn.call("hello", {}, HerdrHelloResultSchema, RPC_TIMEOUT_MS)).rejects.toThrow(/closed/u);
  const viaCopy = openRecordedConnection(copied);
  await expect(viaCopy.conn.call("hello", {}, HerdrHelloResultSchema, RPC_TIMEOUT_MS)).rejects.toThrow(/closed/u);
});
