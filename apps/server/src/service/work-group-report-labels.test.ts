import { expect, it, vi } from "vitest";
import type {
  HerdrAttachSession,
  HerdrClientHandlers,
  HerdrClientPort,
  HerdrFactEvent,
  HerdrSnapshotPayload,
  HerdrTerminal,
} from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createBoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { wrapHerdrClientWithObserver } from "./work-group-report-labels.ts";
import { createWorkGroupService } from "./work-group-service.ts";
import { createDeniedHerdrDispatch } from "../adapters/herdr-dispatch.ts";

class StubHerdrClient implements HerdrClientPort {
  private readonly tag: string;
  private connected = false;
  private capturedHandlers: HerdrClientHandlers | null = null;
  readonly calls: string[] = [];

  constructor(tag: string) {
    this.tag = tag;
  }

  async start(handlers: HerdrClientHandlers): Promise<void> {
    this.calls.push(`start:${this.tag}`);
    this.connected = true;
    this.capturedHandlers = handlers;
    await Promise.resolve();
  }

  async emitSnapshot(snapshot: HerdrSnapshotPayload): Promise<void> {
    if (this.capturedHandlers !== null) await this.capturedHandlers.onSnapshot(snapshot);
  }

  async emitEvent(event: HerdrFactEvent): Promise<void> {
    if (this.capturedHandlers !== null) await this.capturedHandlers.onEvent(event);
  }

  listTerminals(): Promise<{ terminals: HerdrTerminal[]; hidden_finished: number; machines: [] }> {
    this.calls.push(`listTerminals:${this.tag}`);
    return Promise.resolve({ terminals: [], hidden_finished: 0, machines: [] });
  }

  listMachines(): Promise<readonly []> {
    this.calls.push(`listMachines:${this.tag}`);
    return Promise.resolve([]);
  }

  execOnMachine(): Promise<{ stdout: Buffer; stderr: Buffer; truncated: boolean; timed_out: boolean; ms: number }> {
    this.calls.push(`execOnMachine:${this.tag}`);
    return Promise.resolve({ stdout: Buffer.from(this.tag), stderr: Buffer.alloc(0), truncated: false, timed_out: false, ms: 1 });
  }

  readTerminalScreen(): Promise<{ text: string; complete: boolean; how: string }> {
    this.calls.push(`readTerminalScreen:${this.tag}`);
    return Promise.resolve({ text: this.tag, complete: true, how: "screen" });
  }

  putTerminalFile(): Promise<{ path: string; bytes: number }> {
    this.calls.push(`putTerminalFile:${this.tag}`);
    return Promise.resolve({ path: `/tmp/${this.tag}`, bytes: 1 });
  }

  interruptTerminal(): Promise<{ outcome: string; key: string }> {
    this.calls.push(`interruptTerminal:${this.tag}`);
    return Promise.resolve({ outcome: "sent", key: this.tag });
  }

  attachTerminal(): Promise<HerdrAttachSession> {
    this.calls.push(`attachTerminal:${this.tag}`);
    return Promise.resolve({ cols: 80, rows: 24, state: "live", bind: () => undefined, sendCredit: () => undefined, close: () => undefined });
  }

  attachTerminalObserve(): Promise<HerdrAttachSession> {
    this.calls.push(`attachTerminalObserve:${this.tag}`);
    return Promise.resolve({ cols: 80, rows: 24, state: "live", bind: () => undefined, sendCredit: () => undefined, close: () => undefined });
  }

  syncFramedTerminal(): Promise<{ state: "live" }> {
    this.calls.push(`syncFramedTerminal:${this.tag}`);
    return Promise.resolve({ state: "live" });
  }

  setTerminalLabels(params: { readonly terminal: string; readonly labels: Readonly<Record<string, string>> }): Promise<HerdrTerminal> {
    this.calls.push(`setTerminalLabels:${this.tag}`);
    return Promise.resolve({
      address: params.terminal, parent: null, labels: { ...params.labels }, argv: [], cwd: "/", state: "live",
      created_ms: 0, title: this.tag, turn: 0, reported: false,
    });
  }

  getDoc(params: { readonly name: string }): Promise<{ name: string; value: unknown; version: number }> {
    this.calls.push(`getDoc:${this.tag}:${params.name}`);
    return Promise.resolve({ name: params.name, value: { tag: this.tag }, version: 1 });
  }

  readFile(): Promise<{ text: string; first: number; last: number; lines: number }> {
    this.calls.push(`readFile:${this.tag}`);
    return Promise.resolve({ text: this.tag, first: 1, last: 1, lines: 1 });
  }

  waitTerminal(): Promise<{ ended: boolean; reason: string }> {
    this.calls.push(`waitTerminal:${this.tag}`);
    return Promise.resolve({ ended: true, reason: this.tag });
  }

  isConnected(): boolean {
    this.calls.push(`isConnected:${this.tag}`);
    return this.connected;
  }

  close(): Promise<void> {
    this.calls.push(`close:${this.tag}`);
    this.connected = false;
    return Promise.resolve();
  }
}

class MinimalHerdrClient implements HerdrClientPort {
  private readonly tag: string;
  private connected = false;

  constructor(tag: string) {
    this.tag = tag;
  }

  start(): Promise<void> {
    this.connected = true;
    return Promise.resolve();
  }

  listTerminals(): Promise<{ terminals: HerdrTerminal[]; hidden_finished: number; machines: [] }> {
    return Promise.resolve({ terminals: [], hidden_finished: 0, machines: [] });
  }

  listMachines(): Promise<readonly []> {
    return Promise.resolve([]);
  }

  execOnMachine(): Promise<{ stdout: Buffer; stderr: Buffer; truncated: boolean; timed_out: boolean; ms: number }> {
    return Promise.resolve({ stdout: Buffer.from(this.tag), stderr: Buffer.alloc(0), truncated: false, timed_out: false, ms: 0 });
  }

  isConnected(): boolean {
    return this.connected;
  }

  close(): Promise<void> {
    this.connected = false;
    return Promise.resolve();
  }
}

it("preserves ES6 class prototype methods and this binding for all required and optional HerdrClientPort methods", async () => {
  const base = new StubHerdrClient("proto");
  const wrapped = wrapHerdrClientWithObserver(base, () => null);
  await wrapped.start({ onSnapshot: () => undefined, onEvent: () => undefined });
  expect(wrapped.isConnected()).toBe(true);
  await wrapped.listTerminals(true);
  await wrapped.listMachines();
  const execRes = await wrapped.execOnMachine({ machineName: "local", argv: ["echo"], timeoutSeconds: 1 });
  expect(execRes.stdout.toString("utf8")).toBe("proto");
  expect((await wrapped.readTerminalScreen?.({ terminal: "t1" }))?.text).toBe("proto");
  expect((await wrapped.putTerminalFile?.({ terminal: "t1", name: "a", dataBase64: "YQ==" }))?.path).toBe("/tmp/proto");
  expect((await wrapped.interruptTerminal?.({ terminal: "t1" }))?.key).toBe("proto");
  expect((await wrapped.attachTerminal?.({ terminal: "t1" }))?.cols).toBe(80);
  expect((await wrapped.attachTerminalObserve?.({ terminal: "t1" }))?.rows).toBe(24);
  expect((await wrapped.syncFramedTerminal?.("t1"))?.state).toBe("live");
  expect((await wrapped.setTerminalLabels?.({ terminal: "t1", labels: { a: "1" } }))?.title).toBe("proto");
  expect((await wrapped.getDoc?.({ name: "orca-slots" }))?.value).toEqual({ tag: "proto" });
  expect((await wrapped.readFile?.({ path: "/tmp/x" }))?.text).toBe("proto");
  expect((await wrapped.waitTerminal?.({ terminal: "t1", timeout: 1 }))?.reason).toBe("proto");
  await wrapped.close();
  expect(wrapped.isConnected()).toBe(false);

  const minimal = wrapHerdrClientWithObserver(new MinimalHerdrClient("min"), () => null);
  expect("getDoc" in minimal).toBe(false);
  expect("waitTerminal" in minimal).toBe(false);
  expect("readTerminalScreen" in minimal).toBe(false);
});

it("does not block handlers.onSnapshot or handlers.onEvent on slow or failing observer callbacks", async () => {
  const base = new StubHerdrClient("async");
  const seenSnapshots: number[] = [];
  const seenEvents: number[] = [];
  const errors: unknown[] = [];
  const wrapped = wrapHerdrClientWithObserver(
    base,
    () => ({
      onSnapshot: () => new Promise<void>(() => undefined),
      onEvent: () => Promise.reject(new Error("observer boom")),
    }),
    (err) => { errors.push(err); },
  );
  await wrapped.start({
    onSnapshot: (s) => { seenSnapshots.push(s.seq); },
    onEvent: (e) => { seenEvents.push(e.seq); },
  });
  await base.emitSnapshot({ source: "initial", seq: 1, terminals: [], machines: [] });
  await base.emitEvent({ seq: 2, type: "labels", terminal: "t1", data: {} });
  expect(seenSnapshots).toEqual([1]);
  expect(seenEvents).toEqual([2]);
  await vi.waitFor(() => {
    expect(errors).toHaveLength(1);
  });
});

it("logs a warning instead of throwing when handleHerdrSnapshot or handleHerdrFactEvent hits a doc backend failure", async () => {
  const warnings: string[] = [];
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 50, retentionMaxHours: 1 });
  const logger = {
    ...createNoopLogger(),
    warn: (event: string) => { warnings.push(event); },
  };
  class FailingDocClient extends MinimalHerdrClient {
    getDoc(): Promise<{ name: string; value: unknown; version: number }> {
      return Promise.reject(new Error("doc.get unsupported"));
    }
  }
  const client = new FailingDocClient("fail");
  const boardService = createBoardService({
    herdrClient: client,
    projectResolver: { resolveProject: () => Promise.resolve({ kind: "other", id: "other", machineCode: null, name: "Other" }), lookupRemoteRepo: () => Promise.resolve(null), clearCache: () => undefined },
    store, eventBus, logger, activityThrottleMs: 10, crashedAgentRetentionHours: 1, machinePollIntervalMs: 60_000,
  });
  const service = createWorkGroupService({
    herdrClient: client, herdrDispatch: createDeniedHerdrDispatch("denied"), boardService, store, configVersion: "v1", logger,
  });
  await expect(service.handleHerdrSnapshot({ source: "initial", seq: 1, terminals: [], machines: [] })).resolves.toBeUndefined();
  await expect(service.handleHerdrFactEvent({ seq: 2, type: "finished", terminal: "t1", data: {} })).resolves.toBeUndefined();
  expect(warnings.length).toBeGreaterThanOrEqual(2);
  service.close();
  store.close();
});
