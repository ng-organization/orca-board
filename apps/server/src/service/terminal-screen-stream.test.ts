import { TerminalIdSchema, type MachineCode } from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import { HerdrRpcError } from "../adapters/herdr-connection.ts";
import type {
  HerdrAttachSession,
  HerdrAttachStreamHandlers,
  HerdrClientPort,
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
  expect(res.ok).toBe(true);
  if (!res.ok) return;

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
  expect(res.ok).toBe(true);
  if (!res.ok) return;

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
  expect(finished.ok).toBe(true);
  if (!finished.ok) return;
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
  const resizes: Array<{ readonly cols: number; readonly rows: number }> = [];
  const synced: string[] = [];
  const holder: { bound: HerdrAttachStreamHandlers | null } = { bound: null };
  let closed = false;
  const session: HerdrAttachSession = {
    cols: 42, rows: 30, state: "live",
    bind(handlers) { holder.bound = handlers; },
    sendCredit() { /* noop */ },
    sendResize(cols, rows) { resizes.push({ cols, rows }); },
    close() { closed = true; },
  };
  const herdrClient = makeFakeHerdrClient({
    attachTerminal: () => Promise.resolve(session),
    syncFramedTerminal: (term) => { synced.push(term); return Promise.resolve(); },
  });
  const tid = TerminalIdSchema.parse("m1:t3");
  const otherTid = TerminalIdSchema.parse("m1:t4");
  const target = makeTarget({ cols: 113, rows: 37 });

  const watched = await executeWatchTerminalScreen({
    target, terminalId: tid, cols: 42, rows: 30, registry, herdrClient, signal: undefined,
  });
  expect(watched.ok).toBe(true);
  if (!watched.ok) return;

  const initStep = await watched.stream.next();
  expect(initStep.done).toBe(false);
  const initEvent = initStep.value;
  expect(initEvent).toMatchObject({ kind: "init", cols: 42, rows: 30 });
  const streamId = initEvent !== undefined && initEvent.kind === "init" ? (initEvent.streamId ?? "") : "";
  expect(streamId.length).toBeGreaterThan(0);

  const resized = await executeResizeTerminalScreen({
    target, terminalId: tid, streamId, cols: 64, rows: 28, registry, herdrClient,
  });
  expect(resized).toEqual({ ok: true, output: { cols: 64, rows: 28 } });
  expect(resizes).toEqual([{ cols: 64, rows: 28 }]);
  expect(synced).toEqual(["t3"]);

  holder.bound?.onResize(64, 28);
  registry.notifyTerminalSize("t3", 64, 28);
  expect(await watched.stream.next()).toEqual({ done: false, value: { kind: "resize", cols: 64, rows: 28 } });

  registry.notifyTerminalSize("t3", 55, 25);
  expect(await watched.stream.next()).toEqual({ done: false, value: { kind: "resize", cols: 55, rows: 25 } });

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

  await watched.stream.return(undefined);
  expect(closed).toBe(true);
  expect(await executeResizeTerminalScreen({
    target, terminalId: tid, streamId, cols: 70, rows: 24, registry, herdrClient,
  })).toEqual({ ok: false, code: "TERMINAL_NOT_FOUND", terminalId: tid });
});
