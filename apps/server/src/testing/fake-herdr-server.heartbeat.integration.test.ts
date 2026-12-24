// #1719: the shared fake herdr-core sends `heartbeat` like the real one, so an idle board stays connected.
import { afterEach, expect, it, vi } from "vitest";
import { createHerdrClient } from "../adapters/herdr-client.ts";
import { HerdrSubscribeResultSchema } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import {
  ALPHA_TERMINAL, RPC_TIMEOUT_MS, openRecordedConnection, releaseFakeHerdrResources,
  startFakeHerdrServerForTest, type FakeHerdrServerOptions,
} from "./fake-herdr-server-contract-test-fixture.ts";

afterEach(async () => {
  vi.useRealTimers();
  await releaseFakeHerdrResources();
});

it("空闲超过心跳超时以后仍连着，写标签照样成功", async () => {
  const options: FakeHerdrServerOptions & { readonly heartbeatIntervalMs: number } = { terminals: [ALPHA_TERMINAL], heartbeatIntervalMs: 100 };
  const server = await startFakeHerdrServerForTest(options);
  const connection: boolean[] = [];
  // A second subscriber counts the beats, so the test waits for a stretch of them and not for a length of time.
  const listener = openRecordedConnection(server.hcBin);
  const beats = (): number => listener.notifications.filter((n) => n.method === "heartbeat").length;
  await listener.conn.call("events.subscribe", {}, HerdrSubscribeResultSchema, RPC_TIMEOUT_MS);
  const client = createHerdrClient({
    bin: server.hcBin, env: { PATH: process.env["PATH"] }, logger: createNoopLogger(),
    reconnectInitialMs: 50, reconnectMaxMs: 200, heartbeatTimeoutMs: 1_000,
  });
  try {
    await client.start({
      onSnapshot: () => Promise.resolve(), onEvent: () => Promise.resolve(),
      onConnectionState: (connected) => { connection.push(connected); },
    });
    // The idle stretch is what is under test: 25 beats are 2.5 s, more than twice the client's heartbeat timeout.
    // A dropped link ends the wait too, so a server that sends none fails on the line below.
    await vi.waitFor(() => { expect(connection.length > 1 || beats() >= 25).toBe(true); }, { timeout: 4_000, interval: 50 });
    expect(connection).toEqual([true]);
    await expect(client.setTerminalLabels?.({ terminal: "t1", labels: { "orca.pinned": "1" } })).resolves.toMatchObject({ address: "t1" });
  } finally {
    await client.close();
  }
});

it("默认每 15 秒给订阅者发一条 heartbeat，带当前事件序号", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const server = await startFakeHerdrServerForTest({ terminals: [ALPHA_TERMINAL] });
  const { conn, notifications } = openRecordedConnection(server.hcBin);
  const beats = (): unknown[] => notifications.filter((n) => n.method === "heartbeat").map((n) => n.params);
  const roundTrip = (): Promise<unknown> => conn.call("events.subscribe", {}, HerdrSubscribeResultSchema, RPC_TIMEOUT_MS);
  await roundTrip();
  vi.advanceTimersByTime(14_999);
  await roundTrip();
  expect(beats()).toEqual([]);
  vi.advanceTimersByTime(1);
  await vi.waitFor(() => { expect(beats()).toEqual([{ seq: 0 }]); });
  server.emitEvent({ type: "labels", terminal: "t1", data: { labels: {} } });
  vi.advanceTimersByTime(15_000);
  await vi.waitFor(() => { expect(beats()).toEqual([{ seq: 0 }, { seq: 1 }]); });
});
