import { DeviceIdSchema, TerminalIdSchema, type MachineCode } from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import { HerdrRpcError } from "../adapters/herdr-connection.ts";
import type {
  HerdrAttachSession,
  HerdrAttachStreamHandlers,
  HerdrClientPort,
  HerdrFramedTerminalSyncResult,
  HerdrTerminal,
} from "../adapters/herdr-types.ts";
import {
  executeWatchTerminalScreen,
  type WatchTerminalTarget,
} from "./terminal-screen-stream.ts";
import {
  TerminalScreenStreamRegistry,
  executeResizeTerminalScreen,
} from "./terminal-screen-stream-registry.ts";

const DEVICE_A = DeviceIdSchema.parse("dev:device_alpha_01");
const DEVICE_B = DeviceIdSchema.parse("dev:device_bravo_02");

function makeTarget(overrides?: {
  readonly machineCode?: MachineCode;
  readonly machineConnected?: boolean;
  readonly cols?: number;
  readonly rows?: number;
  readonly state?: "live" | "finished";
  readonly reason?: string | null;
}): WatchTerminalTarget {
  const machineCode = overrides?.machineCode ?? "m1";
  const terminal: HerdrTerminal = {
    address: "t3", name: "dev", parent: null, labels: {}, argv: ["zsh"], cwd: "/work",
    state: overrides?.state ?? "live", created_ms: 1000, title: "",
    cols: overrides?.cols ?? 113, rows: overrides?.rows ?? 37, turn: 0, reported: false,
    ...(overrides?.reason !== undefined ? { reason: overrides.reason } : {}),
  };
  return {
    terminal, hcAddress: "t3",
    machineInfo: { machineCode, machineConnected: overrides?.machineConnected ?? true },
  };
}

function makeFakeHerdrClient(overrides: Partial<HerdrClientPort>): HerdrClientPort {
  return {
    start: vi.fn(), listTerminals: vi.fn(), listMachines: vi.fn(), execOnMachine: vi.fn(),
    isConnected: () => true, close: vi.fn(), ...overrides,
  };
}

interface InteractiveSessionState {
  bound: HerdrAttachStreamHandlers | null;
  readonly resizes: Array<{ readonly cols: number; readonly rows: number }>;
  closedCount: number;
}

function makeInteractiveSession(cols = 42, rows = 30) {
  const state: InteractiveSessionState = { bound: null, resizes: [], closedCount: 0 };
  const session: HerdrAttachSession = {
    cols, rows, state: "live",
    bind(handlers) { state.bound = handlers; },
    sendCredit() { /* noop */ },
    sendResize(c, r) { state.resizes.push({ cols: c, rows: r }); },
    close() { state.closedCount += 1; },
  };
  return { session, state };
}

async function openInteractiveStream(params: {
  readonly target: WatchTerminalTarget;
  readonly registry: TerminalScreenStreamRegistry;
  readonly herdrClient: HerdrClientPort;
  readonly deviceId?: typeof DEVICE_A | null;
}) {
  const tid = TerminalIdSchema.parse("m1:t3");
  const watched = await executeWatchTerminalScreen({
    target: params.target, terminalId: tid, cols: 42, rows: 30,
    ...(params.deviceId !== undefined ? { deviceId: params.deviceId } : {}),
    registry: params.registry, herdrClient: params.herdrClient, signal: undefined,
  });
  if (!watched.ok) throw new Error("Expected watchTerminalScreen to succeed");
  const first = await watched.stream.next();
  const streamId = first.value !== undefined && first.value.kind === "init" ? (first.value.streamId ?? "") : "";
  return { tid, stream: watched.stream, streamId };
}

it("emits init before early frames, suppresses duplicate resize, forwards colors and resizes, and sends credit only on pull", async () => {
  const holder: { bound: HerdrAttachStreamHandlers | null } = { bound: null };
  const credits: number[] = [];
  let closedCount = 0;
  const session: HerdrAttachSession = {
    cols: 113, rows: 37, state: "live",
    bind(handlers) {
      holder.bound = handlers;
      handlers.onResize(113, 37);
      handlers.onData(Buffer.from("\x1b[31mhi\x1b[0m", "utf8"));
    },
    sendCredit(bytes) { credits.push(bytes); },
    close() { closedCount += 1; },
  };
  const res = await executeWatchTerminalScreen({
    target: makeTarget(), terminalId: TerminalIdSchema.parse("m1:t3"),
    herdrClient: makeFakeHerdrClient({ attachTerminalObserve: () => Promise.resolve(session) }),
    signal: undefined,
  });
  if (!res.ok) throw new Error("Expected stream");

  expect(await res.stream.next()).toEqual({ done: false, value: { kind: "init", cols: 113, rows: 37 } });
  expect(credits).toEqual([]);
  expect(await res.stream.next()).toEqual({
    done: false,
    value: { kind: "output", data: Buffer.from("\x1b[31mhi\x1b[0m", "utf8").toString("base64") },
  });
  expect(credits).toEqual([]);

  holder.bound?.onResize(140, 45);
  expect(await res.stream.next()).toEqual({ done: false, value: { kind: "resize", cols: 140, rows: 45 } });
  expect(credits).toEqual([11]);

  holder.bound?.onClose("exited");
  holder.bound?.onData(Buffer.from("ignored-after-close", "utf8"));
  expect(await res.stream.next()).toEqual({ done: false, value: { kind: "end", reason: "exited" } });
  expect(await res.stream.next()).toEqual({ done: true, value: undefined });
  expect(closedCount).toBe(1);
});

it("closes attach immediately on abort even while idle", async () => {
  let closedCount = 0;
  const session: HerdrAttachSession = {
    cols: 100, rows: 30, state: "live",
    bind() { /* idle */ },
    sendCredit() { /* noop */ },
    close() { closedCount += 1; },
  };
  const controller = new AbortController();
  const res = await executeWatchTerminalScreen({
    target: makeTarget({ cols: 100, rows: 30 }), terminalId: TerminalIdSchema.parse("m1:t3"),
    herdrClient: makeFakeHerdrClient({ attachTerminalObserve: () => Promise.resolve(session) }),
    signal: controller.signal,
  });
  if (!res.ok) throw new Error("Expected stream");

  await res.stream.next();
  const pendingNext = res.stream.next();
  controller.abort();
  expect(closedCount).toBe(1);
  expect(await pendingNext).toEqual({ done: true, value: undefined });
});

it("returns TERMINAL_NOT_FOUND, MACHINE_UNREACHABLE, and finished-terminal fallback cleanly", async () => {
  const tid = TerminalIdSchema.parse("m1:t3");
  expect(await executeWatchTerminalScreen({ target: null, terminalId: tid, herdrClient: makeFakeHerdrClient({}), signal: undefined }))
    .toEqual({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId: tid });

  expect(await executeWatchTerminalScreen({ target: makeTarget({ machineCode: "m2", machineConnected: false }), terminalId: TerminalIdSchema.parse("m2:t3"), herdrClient: makeFakeHerdrClient({}), signal: undefined }))
    .toEqual({ ok: false, code: "MACHINE_UNREACHABLE", machineCode: "m2" });

  const finished = await executeWatchTerminalScreen({
    target: makeTarget({ state: "finished", reason: "exited" }), terminalId: tid,
    herdrClient: makeFakeHerdrClient({
      attachTerminalObserve: () => Promise.reject(new HerdrRpcError(-32000, "finished", { kind: "finished" })),
      readTerminalScreen: () => Promise.resolve({ text: "line1\nline2\r\nline3\n", complete: true, how: "screen", why: null }),
    }),
    signal: undefined,
  });
  if (!finished.ok) throw new Error("Expected fallback stream");
  const events = [];
  for await (const ev of finished.stream) events.push(ev);
  expect(events).toEqual([
    { kind: "init", cols: 113, rows: 37 },
    { kind: "output", data: Buffer.from("line1\r\nline2\r\nline3\r\n", "utf8").toString("base64") },
    { kind: "end", reason: "exited" },
  ]);
});

it("registers interactive streams with streamId, resizes and deduplicates size events, and rejects invalid/closed/unreachable resize calls", async () => {
  const registry = new TerminalScreenStreamRegistry();
  const synced: string[] = [];
  const { session, state } = makeInteractiveSession(42, 30);
  const herdrClient = makeFakeHerdrClient({
    attachTerminal: () => Promise.resolve(session),
    syncFramedTerminal: (term, sess) => {
      expect(sess).toBe(session);
      synced.push(term);
      return Promise.resolve({ cols: 64, rows: 28, state: "live" });
    },
  });
  const otherTid = TerminalIdSchema.parse("m1:t4");
  const target = makeTarget({ cols: 113, rows: 37 });
  const { tid, stream, streamId } = await openInteractiveStream({ target, registry, herdrClient });
  expect(streamId.length).toBeGreaterThan(0);

  const resized = await executeResizeTerminalScreen({
    target, terminalId: tid, streamId, cols: 64, rows: 28, registry, herdrClient,
  });
  expect(resized).toEqual({ ok: true, output: { cols: 64, rows: 28 } });
  expect(state.resizes).toEqual([{ cols: 64, rows: 28 }]);
  expect(synced).toEqual(["t3"]);

  state.bound?.onResize(64, 28);
  registry.notifyTerminalSize("t3", 64, 28);
  expect(await stream.next()).toEqual({ done: false, value: { kind: "resize", cols: 64, rows: 28 } });

  registry.notifyTerminalSize("t3", 55, 25);
  expect(await stream.next()).toEqual({ done: false, value: { kind: "resize", cols: 55, rows: 25 } });

  expect(await executeResizeTerminalScreen({
    target: makeTarget(), terminalId: otherTid, streamId, cols: 70, rows: 24, registry, herdrClient,
  })).toEqual({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId: otherTid });
  expect(await executeResizeTerminalScreen({
    target, terminalId: tid, streamId: "unknown", cols: 70, rows: 24, registry, herdrClient,
  })).toEqual({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId: tid });
  expect(await executeResizeTerminalScreen({
    target: makeTarget({ machineCode: "m2", machineConnected: false }),
    terminalId: tid, streamId, cols: 70, rows: 24, registry, herdrClient,
  })).toEqual({ ok: false, code: "MACHINE_UNREACHABLE", machineCode: "m2" });

  await stream.return(undefined);
  expect(state.closedCount).toBe(1);
  expect(await executeResizeTerminalScreen({
    target, terminalId: tid, streamId, cols: 70, rows: 24, registry, herdrClient,
  })).toEqual({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId: tid });
});

it("handles stream disconnect, finished state, and not_found error during syncFramedTerminal without leaking streams or broadcasting stale sizes", async () => {
  const registry = new TerminalScreenStreamRegistry();
  const notifySpy = vi.spyOn(registry, "notifyTerminalSize");
  const target = makeTarget();
  const gateHolder: { resolve: ((val: HerdrFramedTerminalSyncResult) => void) | null } = { resolve: null };

  const s1 = makeInteractiveSession();
  const c1 = makeFakeHerdrClient({
    attachTerminal: () => Promise.resolve(s1.session),
    syncFramedTerminal: () => new Promise<HerdrFramedTerminalSyncResult>((resolve) => { gateHolder.resolve = resolve; }),
  });
  const o1 = await openInteractiveStream({ target, registry, herdrClient: c1 });
  const pendingDisconnectResize = executeResizeTerminalScreen({
    target, terminalId: o1.tid, streamId: o1.streamId, cols: 64, rows: 28, registry, herdrClient: c1,
  });
  await o1.stream.return(undefined);
  gateHolder.resolve?.({ cols: 64, rows: 28, state: "live" });
  expect(await pendingDisconnectResize).toEqual({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId: o1.tid });
  expect(notifySpy).not.toHaveBeenCalled();

  const s2 = makeInteractiveSession();
  const c2 = makeFakeHerdrClient({
    attachTerminal: () => Promise.resolve(s2.session),
    syncFramedTerminal: () => Promise.resolve({ cols: 70, rows: 25, state: "finished" }),
  });
  const o2 = await openInteractiveStream({ target, registry, herdrClient: c2 });
  expect(await executeResizeTerminalScreen({
    target, terminalId: o2.tid, streamId: o2.streamId, cols: 70, rows: 25, registry, herdrClient: c2,
  })).toEqual({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId: o2.tid });
  expect(s2.state.closedCount).toBe(1);
  expect(registry.get(o2.streamId)).toBeUndefined();
  expect(notifySpy).not.toHaveBeenCalled();

  const s3 = makeInteractiveSession();
  const c3 = makeFakeHerdrClient({
    attachTerminal: () => Promise.resolve(s3.session),
    syncFramedTerminal: () => Promise.reject(new HerdrRpcError(-32000, "missing", { kind: "not_found" })),
  });
  const o3 = await openInteractiveStream({ target, registry, herdrClient: c3 });
  expect(await executeResizeTerminalScreen({
    target, terminalId: o3.tid, streamId: o3.streamId, cols: 70, rows: 25, registry, herdrClient: c3,
  })).toEqual({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId: o3.tid });
  expect(s3.state.closedCount).toBe(1);
  expect(registry.get(o3.streamId)).toBeUndefined();
  expect(notifySpy).not.toHaveBeenCalled();
});

it("broadcasts authoritative terminal.get dimensions, closes stream when sendResize throws, and isolates streamId by deviceId", async () => {
  const registry = new TerminalScreenStreamRegistry();
  const target = makeTarget();

  const s1 = makeInteractiveSession();
  const c1 = makeFakeHerdrClient({
    attachTerminal: () => Promise.resolve(s1.session),
    syncFramedTerminal: () => Promise.resolve({ cols: 96, rows: 34, state: "live" }),
  });
  const o1 = await openInteractiveStream({ target, registry, herdrClient: c1, deviceId: DEVICE_A });

  expect(await executeResizeTerminalScreen({
    target, terminalId: o1.tid, streamId: o1.streamId, cols: 64, rows: 28, deviceId: DEVICE_B, registry, herdrClient: c1,
  })).toEqual({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId: o1.tid });
  expect(await executeResizeTerminalScreen({
    target, terminalId: o1.tid, streamId: o1.streamId, cols: 64, rows: 28, deviceId: null, registry, herdrClient: c1,
  })).toEqual({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId: o1.tid });
  expect(s1.state.closedCount).toBe(0);

  expect(await executeResizeTerminalScreen({
    target, terminalId: o1.tid, streamId: o1.streamId, cols: 64, rows: 28, deviceId: DEVICE_A, registry, herdrClient: c1,
  })).toEqual({ ok: true, output: { cols: 96, rows: 34 } });
  expect(await o1.stream.next()).toEqual({ done: false, value: { kind: "resize", cols: 96, rows: 34 } });
  await o1.stream.return(undefined);

  let closedOnSendFailure = 0;
  const brokenSession: HerdrAttachSession = {
    cols: 42, rows: 30, state: "live",
    bind: () => undefined,
    sendCredit: () => undefined,
    sendResize: () => { throw new Error("herdr attach session is closed"); },
    close: () => { closedOnSendFailure += 1; },
  };
  const c2 = makeFakeHerdrClient({ attachTerminal: () => Promise.resolve(brokenSession) });
  const o2 = await openInteractiveStream({ target, registry, herdrClient: c2 });
  expect(await executeResizeTerminalScreen({
    target, terminalId: o2.tid, streamId: o2.streamId, cols: 64, rows: 28, registry, herdrClient: c2,
  })).toEqual({ ok: false, code: "MACHINE_UNREACHABLE", machineCode: "m1" });
  expect(closedOnSendFailure).toBe(1);
  expect(registry.get(o2.streamId)).toBeUndefined();
});
