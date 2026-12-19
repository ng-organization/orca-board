// #892 R1 review coverage: RESIZE frames on attach/resize, repeat framed hello, undefined handler result, and event seq.
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { FramedHelloResultSchema } from "../adapters/herdr-framed-protocol.ts";
import { HerdrSubscribeResultSchema } from "../adapters/herdr-types.ts";
import {
  ALPHA_TERMINAL, RPC_TIMEOUT_MS, createTrackedHerdrClient, decodeWireMessage,
  openRawFramedSession, openRecordedConnection, releaseFakeHerdrResources, startFakeHerdrServerForTest,
  waitForFrameMessage,
} from "./fake-herdr-server-contract-test-fixture.ts";

afterEach(async () => {
  await releaseFakeHerdrResources();
});

it("sends an initial RESIZE frame after attach and broadcasts RESIZE on terminal.resize and peer attach resize", async () => {
  const server = await startFakeHerdrServerForTest({ framed: true, terminals: [ALPHA_TERMINAL] });
  const firstClient = createTrackedHerdrClient(server.hcBin);
  const firstSession = await firstClient.attachTerminal?.({ terminal: "t1", cols: 100, rows: 30 });
  const firstResizes: [number, number][] = [];
  firstSession?.bind({
    onData: () => undefined,
    onResize: (cols, rows) => { firstResizes.push([cols, rows]); },
    onClose: () => undefined,
  });

  await vi.waitFor(() => {
    expect(firstResizes).toContainEqual([100, 30]);
  }, { timeout: RPC_TIMEOUT_MS });

  const { conn } = openRecordedConnection(server.hcBin);
  await conn.call("terminal.resize", { terminal: "t1", cols: 132, rows: 43 }, z.unknown(), RPC_TIMEOUT_MS);
  await vi.waitFor(() => {
    expect(firstResizes).toContainEqual([132, 43]);
  }, { timeout: RPC_TIMEOUT_MS });

  const secondClient = createTrackedHerdrClient(server.hcBin);
  const secondSession = await secondClient.attachTerminal?.({ terminal: "t1", cols: 110, rows: 35 });
  const secondResizes: [number, number][] = [];
  secondSession?.bind({
    onData: () => undefined,
    onResize: (cols, rows) => { secondResizes.push([cols, rows]); },
    onClose: () => undefined,
  });
  await vi.waitFor(() => {
    expect(secondResizes).toContainEqual([110, 35]);
    expect(firstResizes).toContainEqual([110, 35]);
  }, { timeout: RPC_TIMEOUT_MS });
  expect(secondResizes).toEqual([[110, 35]]);

  secondSession?.sendResize?.(120, 40);
  await vi.waitFor(() => {
    expect(firstResizes).toContainEqual([120, 40]);
    expect(secondResizes).toContainEqual([120, 40]);
  }, { timeout: RPC_TIMEOUT_MS });
});

it("keeps framed parser on repeat hello, normalizes undefined handler results to null, and advances event seq", async () => {
  const server = await startFakeHerdrServerForTest({ framed: true, terminals: [ALPHA_TERMINAL] });
  const session = openRawFramedSession(server.hcBin);
  session.sendLine({ jsonrpc: "2.0", id: 0, method: "hello", params: { framed: true } });
  const helloLine = await vi.waitFor(() => {
    const line = session.helloLines[0];
    if (line === undefined) throw new Error("no hello line yet");
    return line;
  }, { timeout: RPC_TIMEOUT_MS });
  expect(FramedHelloResultSchema.parse(decodeWireMessage(helloLine).result).framed).toBe(true);

  session.sendFrameRpc(1, "hello", { framed: true });
  const repeatHello = await waitForFrameMessage(session, 0, (message) => message.id === 1);
  expect(FramedHelloResultSchema.parse(repeatHello.result).framed).toBe(true);

  server.setHandler("terminal.read", () => undefined);
  session.sendFrameRpc(2, "terminal.read", { terminal: "t1" });
  const nullResult = await waitForFrameMessage(session, 0, (message) => message.id === 2);
  expect(nullResult.result).toBeNull();

  server.emitEvent({ type: "title", terminal: "t1", data: { title: "seq-one" } });
  server.emitEvent({ type: "title", terminal: "t1", data: { title: "seq-two" } });
  const { conn } = openRecordedConnection(server.hcBin);
  const sub = await conn.call("events.subscribe", {}, HerdrSubscribeResultSchema, RPC_TIMEOUT_MS);
  expect(sub.seq).toBe(2);
});
