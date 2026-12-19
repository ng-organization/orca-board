import {
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  CreatePairingOutputSchema,
  ExchangePairingOutputSchema,
  LOCAL_MACHINE_CODE,
  ProjectIdSchema,
  TerminalIdSchema,
  type TerminalScreenStreamEvent,
} from "@orca-board/contract";
import { call } from "@orpc/server";
import { expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type {
  HerdrAttachSession,
  HerdrAttachStreamHandlers,
  HerdrClientPort,
  HerdrFactEvent,
  HerdrTerminal,
} from "../adapters/herdr-types.ts";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import { createSqliteStore, type StoragePort } from "../adapters/sqlite-store.ts";
import { createAuthService, type AuthService } from "../service/auth-service.ts";
import { createBoardService, type BoardService } from "../service/board-service.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import { createHttpApp } from "./http-app.ts";
import { attachLeaseToStream, createOrpcRouter } from "./orpc-router.ts";
import type { RequestContext } from "./orpc-shared.ts";

const TERM_ID = TerminalIdSchema.parse("m1:t3");

interface AttachProbe {
  handlers: HerdrAttachStreamHandlers | null;
  resizes: Array<{ readonly cols: number; readonly rows: number }>;
  inputs: Buffer[];
  closed: boolean;
}

function buildWatchHerdrFixture(createdMs: number) {
  const attaches = new Set<AttachProbe>();
  const eventSink: { onEvent: ((ev: HerdrFactEvent) => void | Promise<void>) | null } = { onEvent: null };
  const terminals: readonly HerdrTerminal[] = [
    {
      address: "t3", name: "shell", parent: null, labels: {}, argv: ["zsh"], cwd: "/tmp", state: "live",
      created_ms: createdMs, title: "zsh", turn: 0, reported: false, pid: process.pid, cols: 120, rows: 40,
      status: null, foreground: { pid: process.pid, name: "zsh", argv: ["zsh"], cwd: "/tmp" },
    },
  ];
  const herdrClient: HerdrClientPort = {
    start: async (h) => {
      eventSink.onEvent = h.onEvent;
      await h.onSnapshot({ source: "initial", seq: 1, terminals, machines: [] });
    },
    listTerminals: () => Promise.resolve({ terminals: [...terminals], hidden_finished: 0, machines: [] }),
    listMachines: () => Promise.resolve([]),
    execOnMachine: () => Promise.resolve(fakeHcExecResult()),
    attachTerminalObserve: (params) => {
      const interactive = params.cols !== undefined && params.rows !== undefined;
      const entry: AttachProbe = { handlers: null, resizes: [], inputs: [], closed: false };
      attaches.add(entry);
      const sess: HerdrAttachSession = {
        cols: interactive ? params.cols : 120, rows: interactive ? params.rows : 40, state: "live",
        bind: (h) => { entry.handlers = h; },
        sendCredit: () => undefined,
        ...(interactive
          ? {
              sendResize: (cols: number, rows: number) => { entry.resizes.push({ cols, rows }); },
              sendInput: (data: Buffer) => { entry.inputs.push(Buffer.from(data)); },
            }
          : {}),
        close: () => { entry.closed = true; attaches.delete(entry); },
      };
      return Promise.resolve(sess);
    },
    isConnected: () => true,
    close: () => Promise.resolve(),
  };
  return {
    herdrClient,
    attaches,
    emitSizeEvent: (cols: number, rows: number) =>
      eventSink.onEvent?.({ seq: 2, type: "size", terminal: "t3", data: { cols, rows } }),
  };
}

function issuePairedDeviceToken(authService: AuthService, advance: (ms: number) => void, deviceName: string): string {
  const pairing = CreatePairingOutputSchema.parse(authService.createPairing({ deviceName }));
  advance(1_100);
  const exchanged = authService.exchangePairing({ kind: "one_time_code", code: pairing.code });
  if (!exchanged.ok) throw new Error("Expected pairing exchange to succeed");
  return ExchangePairingOutputSchema.parse(exchanged.output).token;
}

function createSpiedAuthFixture(store: StoragePort, logger: ServerLogger, clock: { now: () => Date; advance: (ms: number) => void }) {
  const baseAuth = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null, now: clock.now });
  baseAuth.ensureOwnerToken();
  const deviceToken = issuePairedDeviceToken(baseAuth, clock.advance, "Watch Device");

  const counters = { acquires: 0, releases: 0 };
  const authService = new Proxy(baseAuth, {
    get(target, prop): unknown {
      if (prop === "acquireDeviceStreamLease") {
        return (...args: Parameters<AuthService["acquireDeviceStreamLease"]>) => {
          counters.acquires += 1;
          const lease = target.acquireDeviceStreamLease(...args);
          return { signal: lease.signal, release: () => { counters.releases += 1; lease.release(); } };
        };
      }
      const val: unknown = Reflect.get(target, prop, target);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
  return { baseAuth, authService, deviceToken, counters };
}

async function createSpiedBoardFixture(herdrClient: HerdrClientPort, store: StoragePort, logger: ServerLogger, now: () => Date) {
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 24, now });
  const baseBoard = createBoardService({
    herdrClient, store, eventBus, logger, activityThrottleMs: 100, crashedAgentRetentionHours: 24, machinePollIntervalMs: 60_000, now,
    projectResolver: {
      resolveProject: () => Promise.resolve({ kind: "local" as const, id: ProjectIdSchema.parse("local:m1:0123456789abcdef"), machineCode: LOCAL_MACHINE_CODE, name: "demo" }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
  });
  await baseBoard.start();
  const counters = { innerReturnCalls: 0, innerThrowCalls: 0, innerDisposeCalls: 0 };
  const boardService = new Proxy(baseBoard, {
    get(target, prop): unknown {
      if (prop === "watchTerminalScreen") {
        return async (...args: Parameters<BoardService["watchTerminalScreen"]>) => {
          const res = await target.watchTerminalScreen(...args);
          if (!res.ok) return res;
          const inner = res.stream;
          const spied: AsyncGenerator<TerminalScreenStreamEvent, void, void> = {
            [Symbol.asyncIterator]: () => spied,
            [Symbol.asyncDispose]: async () => { counters.innerDisposeCalls += 1; await inner[Symbol.asyncDispose](); },
            next: (...nextArgs) => inner.next(...nextArgs),
            return: (val) => { counters.innerReturnCalls += 1; return inner.return(val); },
            throw: (err) => { counters.innerThrowCalls += 1; return inner.throw(err); },
          };
          return { ok: true as const, stream: spied };
        };
      }
      const val: unknown = Reflect.get(target, prop, target);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
  return { baseBoard, boardService, counters };
}

async function createWatchScreenRouterHarness() {
  let nowMs = Date.parse("2026-12-15T12:00:00.000Z");
  const clock = { now: () => new Date(nowMs), advance: (ms: number) => { nowMs += ms; } };
  const { herdrClient, attaches, emitSizeEvent } = buildWatchHerdrFixture(nowMs);
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createNoopLogger();
  const authFx = createSpiedAuthFixture(store, logger, clock);
  const boardFx = await createSpiedBoardFixture(herdrClient, store, logger, clock.now);
  const router = createOrpcRouter({ authService: authFx.authService, boardService: boardFx.boardService, logger });
  const context: RequestContext = {
    contractVersionHeader: CONTRACT_VERSION,
    authorizationHeader: `Bearer ${authFx.deviceToken}`,
    lastEventIdHeader: undefined,
    signal: undefined,
  };
  return {
    router, context, attaches, emitSizeEvent,
    authService: authFx.authService, boardService: boardFx.boardService, logger,
    pairAnotherDeviceContext: (name: string): RequestContext => ({
      ...context,
      authorizationHeader: `Bearer ${issuePairedDeviceToken(authFx.authService, clock.advance, name)}`,
    }),
    counts: () => ({
      openAttaches: attaches.size,
      leaseAcquires: authFx.counters.acquires,
      leaseReleases: authFx.counters.releases,
      ...boardFx.counters,
    }),
    cleanup: async () => { await boardFx.baseBoard.stop(); authFx.baseAuth.flushDeviceUsage(); store.close(); },
  };
}

it("forwards return(), throw(), and asyncDispose before first next() on watchScreen stream, closing HerdrAttachSession and releasing lease idempotently", async () => {
  const h = await createWatchScreenRouterHarness();
  try {
    const stream1 = await call(h.router.terminals.watchScreen, { terminalId: TERM_ID }, { context: h.context });
    expect(h.counts()).toMatchObject({ openAttaches: 1, leaseAcquires: 1, leaseReleases: 0 });
    expect(await stream1.return(undefined)).toEqual({ value: undefined, done: true });
    expect(h.counts()).toMatchObject({ openAttaches: 0, leaseAcquires: 1, leaseReleases: 1, innerReturnCalls: 1 });
    await stream1.return(undefined);
    expect(h.counts().leaseReleases).toBe(1);

    const stream2 = await call(h.router.terminals.watchScreen, { terminalId: TERM_ID }, { context: h.context });
    expect(h.counts()).toMatchObject({ openAttaches: 1, leaseAcquires: 2, leaseReleases: 1 });
    await expect(stream2.throw(new Error("pre_first_frame_cancel"))).rejects.toThrow("pre_first_frame_cancel");
    expect(h.counts()).toMatchObject({ openAttaches: 0, leaseAcquires: 2, leaseReleases: 2 });
    expect(h.counts().innerReturnCalls + h.counts().innerThrowCalls + h.counts().innerDisposeCalls).toBe(2);

    const stream3 = await call(h.router.terminals.watchScreen, { terminalId: TERM_ID }, { context: h.context });
    expect(h.counts().openAttaches).toBe(1);
    await stream3[Symbol.asyncDispose]();
    expect(h.counts()).toMatchObject({ openAttaches: 0, leaseAcquires: 3, leaseReleases: 3 });
  } finally {
    await h.cleanup();
  }
});

it("directly proxies return(), throw(), asyncDispose, and next() errors on attachLeaseToStream before and after first next()", async () => {
  const makeProbeStream = (failSecondNext = false) => {
    const calls = { next: 0, return: 0, throw: 0, dispose: 0, closed: false };
    const inner: AsyncGenerator<number, void, void> = {
      [Symbol.asyncIterator]: () => inner,
      [Symbol.asyncDispose]: () => { calls.dispose += 1; calls.closed = true; return Promise.resolve(); },
      next: () => {
        calls.next += 1;
        if (failSecondNext && calls.next >= 2) return Promise.reject(new Error("inner_next_boom"));
        return calls.next === 1 ? Promise.resolve({ value: 42, done: false }) : Promise.resolve({ value: undefined, done: true });
      },
      return: () => { calls.return += 1; calls.closed = true; return Promise.resolve({ value: undefined, done: true }); },
      throw: (err?: unknown) => { calls.throw += 1; calls.closed = true; return Promise.reject(err instanceof Error ? err : new Error(String(err))); },
    };
    return { inner, calls };
  };

  let r1 = 0;
  const p1 = makeProbeStream();
  const w1 = attachLeaseToStream(p1.inner, () => { r1 += 1; });
  expect(w1[Symbol.asyncIterator]()).toBe(w1);
  expect(await w1.return(undefined)).toEqual({ value: undefined, done: true });
  expect({ ...p1.calls, r1 }).toEqual({ next: 0, return: 1, throw: 0, dispose: 0, closed: true, r1: 1 });
  await w1.return(undefined);
  expect(r1).toBe(1);

  let r2 = 0;
  const p2 = makeProbeStream();
  const w2 = attachLeaseToStream(p2.inner, () => { r2 += 1; });
  await expect(w2.throw(new Error("direct_pre_next_throw"))).rejects.toThrow("direct_pre_next_throw");
  expect({ ...p2.calls, r2 }).toEqual({ next: 0, return: 0, throw: 1, dispose: 0, closed: true, r2: 1 });

  let r3 = 0;
  const p3 = makeProbeStream();
  const w3 = attachLeaseToStream(p3.inner, () => { r3 += 1; });
  await w3[Symbol.asyncDispose]();
  expect({ ...p3.calls, r3 }).toEqual({ next: 0, return: 0, throw: 0, dispose: 1, closed: true, r3: 1 });

  let r4 = 0;
  const p4 = makeProbeStream(true);
  const w4 = attachLeaseToStream(p4.inner, () => { r4 += 1; });
  expect(await w4.next()).toEqual({ value: 42, done: false });
  expect(r4).toBe(0);
  await expect(w4.next()).rejects.toThrow("inner_next_boom");
  expect(r4).toBe(1);
  await w4.return(undefined);
  expect(r4).toBe(1);
});

it("forwards return() and throw() after next() and releases lease once when watchScreen ends naturally", async () => {
  const h = await createWatchScreenRouterHarness();
  try {
    const stream1 = await call(h.router.terminals.watchScreen, { terminalId: TERM_ID }, { context: h.context });
    expect(await stream1.next()).toEqual({ value: { kind: "init", cols: 120, rows: 40 }, done: false });
    expect(h.counts().leaseReleases).toBe(0);
    await stream1.return(undefined);
    expect(h.counts()).toMatchObject({ openAttaches: 0, leaseAcquires: 1, leaseReleases: 1 });

    const stream2 = await call(h.router.terminals.watchScreen, { terminalId: TERM_ID }, { context: h.context });
    expect((await stream2.next()).done).toBe(false);
    for (const probe of h.attaches) probe.handlers?.onClose("exited");
    expect(await stream2.next()).toEqual({ value: { kind: "end", reason: "exited" }, done: false });
    expect(await stream2.next()).toEqual({ value: undefined, done: true });
    expect(h.counts()).toMatchObject({ openAttaches: 0, leaseAcquires: 2, leaseReleases: 2 });

    const stream3 = await call(h.router.terminals.watchScreen, { terminalId: TERM_ID }, { context: h.context });
    expect((await stream3.next()).done).toBe(false);
    await expect(stream3.throw(new Error("mid_stream_abort"))).rejects.toThrow("mid_stream_abort");
    expect(h.counts()).toMatchObject({ openAttaches: 0, leaseAcquires: 3, leaseReleases: 3 });
  } finally {
    await h.cleanup();
  }
});

it("routes sized watchScreen, resizeScreen, cross-device streamId isolation, herdr size events, and HTTP single-dimension 400 validation", async () => {
  const h = await createWatchScreenRouterHarness();
  try {
    const app = createHttpApp({ authService: h.authService, boardService: h.boardService, logger: h.logger, sseHeartbeatSeconds: 15 });
    const headers = { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: h.context.authorizationHeader ?? "" };
    const badCols = await app.request("/api/terminals/m1%3At3/screen/stream?cols=42", { headers });
    expect(badCols.status).toBe(400);
    const badRows = await app.request("/api/terminals/m1%3At3/screen/stream?rows=30", { headers });
    expect(badRows.status).toBe(400);

    const stream = await call(h.router.terminals.watchScreen, { terminalId: TERM_ID, cols: 42, rows: 30 }, { context: h.context });
    const first = await stream.next();
    expect(first.value).toMatchObject({ kind: "init", cols: 42, rows: 30 });
    const streamId = typeof first.value === "object" && first.value !== null && "streamId" in first.value && typeof first.value.streamId === "string" ? first.value.streamId : "";
    expect(streamId.length).toBeGreaterThan(0);

    const otherDeviceCtx = h.pairAnotherDeviceContext("Second Device");
    const localOwnerCtx: RequestContext = { ...h.context, authorizationHeader: `Bearer ${h.authService.ensureOwnerToken()}` };
    await expect(call(h.router.terminals.resizeScreen, { terminalId: TERM_ID, streamId, cols: 70, rows: 24 }, { context: otherDeviceCtx })).rejects.toThrow("TERMINAL_NOT_FOUND");
    await expect(call(h.router.terminals.resizeScreen, { terminalId: TERM_ID, streamId, cols: 70, rows: 24 }, { context: localOwnerCtx })).rejects.toThrow("TERMINAL_NOT_FOUND");
    await expect(call(h.router.terminals.sendScreenInput, { terminalId: TERM_ID, streamId, data: "ls\r" }, { context: localOwnerCtx })).rejects.toThrow("BOARD_DEVICE_CREDENTIAL_REQUIRED");
    await expect(call(h.router.terminals.sendScreenInput, { terminalId: TERM_ID, streamId, data: "ls\r" }, { context: otherDeviceCtx })).rejects.toThrow("TERMINAL_NOT_FOUND");
    await expect(call(h.router.terminals.sendScreenInput, { terminalId: TerminalIdSchema.parse("m1:t999"), streamId, data: "ls\r" }, { context: h.context })).rejects.toThrow("TERMINAL_NOT_FOUND");

    const sentOut = await call(h.router.terminals.sendScreenInput, { terminalId: TERM_ID, streamId, data: "你好\x1b[A\r" }, { context: h.context });
    expect(sentOut).toEqual({ bytes: Buffer.byteLength("你好\x1b[A\r", "utf8") });
    const probe = [...h.attaches][0];
    expect(Buffer.concat(probe?.inputs ?? []).toString("utf8")).toBe("你好\x1b[A\r");

    const out = await call(h.router.terminals.resizeScreen, { terminalId: TERM_ID, streamId, cols: 64, rows: 28 }, { context: h.context });
    expect(out).toEqual({ cols: 64, rows: 28 });
    expect(await stream.next()).toEqual({ value: { kind: "resize", cols: 64, rows: 28 }, done: false });

    await h.emitSizeEvent(88, 32);
    expect(await stream.next()).toEqual({ value: { kind: "resize", cols: 88, rows: 32 }, done: false });

    await stream.return(undefined);
    await expect(call(h.router.terminals.resizeScreen, { terminalId: TERM_ID, streamId, cols: 70, rows: 24 }, { context: h.context })).rejects.toThrow("TERMINAL_NOT_FOUND");
    await expect(call(h.router.terminals.sendScreenInput, { terminalId: TERM_ID, streamId, data: "x" }, { context: h.context })).rejects.toThrow("TERMINAL_NOT_FOUND");
  } finally {
    await h.cleanup();
  }
});
