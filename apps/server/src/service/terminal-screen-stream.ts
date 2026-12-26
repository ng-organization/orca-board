import { randomUUID } from "node:crypto";
import {
  LOCAL_MACHINE_CODE,
  type DeviceId,
  type MachineCode,
  type TerminalId,
  type TerminalScreenStreamEvent,
} from "@orca-board/contract";
import { extractHerdrRpcErrorKind } from "../adapters/herdr-actions.ts";
import type {
  HerdrAttachParams, HerdrAttachSession, HerdrClientPort, HerdrTerminal,
} from "../adapters/herdr-types.ts";
import type { TerminalScreenStreamRegistry } from "./terminal-screen-stream-registry.ts";

const DEFAULT_STREAM_COLS = 80;
const DEFAULT_STREAM_ROWS = 24;
const MAX_STREAM_DIMENSION = 65535;

export interface WatchTerminalTarget {
  readonly terminal: HerdrTerminal | null;
  readonly hcAddress: string | null;
  readonly machineInfo: { readonly machineCode: MachineCode; readonly machineConnected: boolean };
}

export type WatchTerminalScreenResult =
  | { readonly ok: true; readonly stream: AsyncGenerator<TerminalScreenStreamEvent, void, void> }
  | { readonly ok: false; readonly code: "TERMINAL_NOT_FOUND"; readonly terminalId: TerminalId }
  | { readonly ok: false; readonly code: "MACHINE_UNREACHABLE"; readonly machineCode: MachineCode };

interface QueuedScreenEvent {
  readonly event: TerminalScreenStreamEvent;
  readonly creditBytes: number;
}

function clampStreamDimension(raw: number | undefined, fallback: number): number {
  return Math.max(1, Math.min(MAX_STREAM_DIMENSION, Math.floor(raw ?? fallback)));
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function createStaticEventIterator(
  events: readonly TerminalScreenStreamEvent[],
): AsyncGenerator<TerminalScreenStreamEvent, void, void> {
  let index = 0;
  let closed = false;
  const iterator: AsyncGenerator<TerminalScreenStreamEvent, void, void> = {
    [Symbol.asyncIterator]: () => iterator,
    [Symbol.asyncDispose]: () => { closed = true; return Promise.resolve(); },
    next: () => {
      const value = closed ? undefined : events[index];
      if (value === undefined) { closed = true; return Promise.resolve({ value: undefined, done: true }); }
      index += 1;
      return Promise.resolve({ value, done: false });
    },
    return: () => { closed = true; return Promise.resolve({ value: undefined, done: true }); },
    throw: (err?: unknown) => {
      closed = true;
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    },
  };
  return iterator;
}

class LiveTerminalScreenStream {
  private readonly session: HerdrAttachSession;
  private readonly signal: AbortSignal | undefined;
  private readonly onDispose: (() => void) | undefined;
  private readonly queue: QueuedScreenEvent[];
  private lastCols: number;
  private lastRows: number;
  private pendingCreditBytes = 0;
  private remoteClosed = false;
  private aborted = false;
  private disposed = false;
  private waiter: (() => void) | null = null;
  private readonly onAbortListener: () => void;

  constructor(params: {
    readonly session: HerdrAttachSession;
    readonly initCols: number;
    readonly initRows: number;
    readonly streamId?: string;
    readonly signal: AbortSignal | undefined;
    readonly onDispose?: () => void;
  }) {
    this.session = params.session;
    this.signal = params.signal;
    this.onDispose = params.onDispose;
    this.lastCols = params.initCols;
    this.lastRows = params.initRows;
    const initEvent: TerminalScreenStreamEvent = {
      kind: "init",
      cols: params.initCols,
      rows: params.initRows,
      ...(params.streamId !== undefined ? { streamId: params.streamId } : {}),
    };
    this.queue = [{ event: initEvent, creditBytes: 0 }];
    this.onAbortListener = (): void => { this.abortNow(); };
    this.signal?.addEventListener("abort", this.onAbortListener, { once: true });
    this.session.bind({
      onData: (payload) => { this.handleData(payload); },
      onResize: (cols, rows) => { this.handleResize(cols, rows); },
      onClose: (reason) => { this.handleClose(reason); },
    });
    if (isSignalAborted(this.signal)) this.abortNow();
  }

  private notifyDisposed(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.onDispose?.();
  }

  private wake(): void {
    const fn = this.waiter;
    this.waiter = null;
    if (fn !== null) fn();
  }

  private handleData(payload: Buffer): void {
    if (this.aborted || this.remoteClosed || payload.length === 0) return;
    this.queue.push({ event: { kind: "output", data: payload.toString("base64") }, creditBytes: payload.length });
    this.wake();
  }

  private handleResize(cols: number, rows: number): void {
    if (this.aborted || this.remoteClosed) return;
    if (cols === this.lastCols && rows === this.lastRows) return;
    this.lastCols = cols;
    this.lastRows = rows;
    this.queue.push({ event: { kind: "resize", cols, rows }, creditBytes: 0 });
    this.wake();
  }

  private handleClose(reason: string): void {
    if (this.aborted || this.remoteClosed) return;
    this.remoteClosed = true;
    this.notifyDisposed();
    this.queue.push({ event: { kind: "end", reason: reason.length > 0 ? reason : "closed" }, creditBytes: 0 });
    this.wake();
  }

  private flushPendingCredit(): void {
    if (this.pendingCreditBytes <= 0 || this.aborted || this.remoteClosed) return;
    const bytes = this.pendingCreditBytes;
    this.pendingCreditBytes = 0;
    this.session.sendCredit(bytes);
  }

  private abortNow(): void {
    if (this.aborted) return;
    this.aborted = true;
    this.queue.length = 0;
    this.pendingCreditBytes = 0;
    this.signal?.removeEventListener("abort", this.onAbortListener);
    this.notifyDisposed();
    this.session.close();
    this.wake();
  }

  private finishCleanly(): void {
    this.signal?.removeEventListener("abort", this.onAbortListener);
    this.notifyDisposed();
    this.session.close();
  }

  private waitForEvent(): Promise<void> {
    if (this.queue.length > 0 || this.aborted || this.remoteClosed) return Promise.resolve();
    return new Promise<void>((resolve) => { this.waiter = resolve; });
  }

  notifyResize(cols: number, rows: number): void { this.handleResize(cols, rows); }
  close(): void { this.abortNow(); }
  isClosed(): boolean { return this.aborted || this.remoteClosed; }

  async next(): Promise<IteratorResult<TerminalScreenStreamEvent, void>> {
    this.flushPendingCredit();
    while (this.queue.length === 0) {
      if (this.aborted || this.remoteClosed) {
        this.finishCleanly();
        return { value: undefined, done: true };
      }
      await this.waitForEvent();
    }
    const item = this.queue.shift();
    if (item === undefined || this.aborted) {
      this.finishCleanly();
      return { value: undefined, done: true };
    }
    this.pendingCreditBytes += item.creditBytes;
    return { value: item.event, done: false };
  }

  toAsyncIterator(): AsyncGenerator<TerminalScreenStreamEvent, void, void> {
    const iterator: AsyncGenerator<TerminalScreenStreamEvent, void, void> = {
      [Symbol.asyncIterator]: () => iterator,
      [Symbol.asyncDispose]: () => { this.abortNow(); return Promise.resolve(); },
      next: () => this.next(),
      return: () => { this.abortNow(); return Promise.resolve({ value: undefined, done: true }); },
      throw: (err?: unknown) => {
        this.abortNow();
        return Promise.reject(err instanceof Error ? err : new Error(String(err)));
      },
    };
    return iterator;
  }
}

async function buildFinishedTerminalStream(params: {
  readonly target: WatchTerminalTarget;
  readonly hcAddress: string;
  readonly herdrClient: HerdrClientPort;
}): Promise<AsyncGenerator<TerminalScreenStreamEvent, void, void>> {
  const cols = clampStreamDimension(params.target.terminal?.cols, DEFAULT_STREAM_COLS);
  const rows = clampStreamDimension(params.target.terminal?.rows, DEFAULT_STREAM_ROWS);
  const rawReason = params.target.terminal?.reason;
  const reason = typeof rawReason === "string" && rawReason.trim().length > 0 ? rawReason.trim() : "finished";
  const events: TerminalScreenStreamEvent[] = [{ kind: "init", cols, rows }];
  if (params.herdrClient.readTerminalScreen !== undefined) {
    try {
      const readRes = await params.herdrClient.readTerminalScreen({ terminal: params.hcAddress, lines: 0, lane: "view" });
      if (readRes.text.length > 0) {
        const normalized = readRes.text.replace(/\r?\n/gu, "\r\n");
        events.push({ kind: "output", data: Buffer.from(normalized, "utf8").toString("base64") });
      }
    } catch (err: unknown) {
      if (extractHerdrRpcErrorKind(err) !== "not_found") {
        events.push({ kind: "end", reason });
        return createStaticEventIterator(events);
      }
    }
  }
  events.push({ kind: "end", reason });
  return createStaticEventIterator(events);
}

async function mapAttachError(params: {
  readonly err: unknown;
  readonly target: WatchTerminalTarget;
  readonly hcAddress: string;
  readonly terminalId: TerminalId;
  readonly herdrClient: HerdrClientPort;
}): Promise<WatchTerminalScreenResult> {
  const kind = extractHerdrRpcErrorKind(params.err);
  if (kind === "not_found") return { ok: false, code: "TERMINAL_NOT_FOUND", terminalId: params.terminalId };
  if (kind === "finished") return { ok: true, stream: await buildFinishedTerminalStream(params) };
  return { ok: false, code: "MACHINE_UNREACHABLE", machineCode: params.target.machineInfo.machineCode };
}

function canAttachTerminal(herdrClient: HerdrClientPort): boolean {
  return "attachTerminal" in herdrClient || "attachTerminalObserve" in herdrClient;
}

function callHerdrAttach(herdrClient: HerdrClientPort, attachParams: HerdrAttachParams): Promise<HerdrAttachSession> {
  if (herdrClient.attachTerminal !== undefined) return herdrClient.attachTerminal(attachParams);
  if (herdrClient.attachTerminalObserve !== undefined) return herdrClient.attachTerminalObserve(attachParams);
  return Promise.reject(new Error("attach not supported"));
}

export async function executeWatchTerminalScreen(params: {
  readonly target: WatchTerminalTarget | null;
  readonly terminalId: TerminalId;
  readonly cols?: number;
  readonly rows?: number;
  readonly deviceId?: DeviceId | null;
  readonly registry?: TerminalScreenStreamRegistry;
  readonly herdrClient: HerdrClientPort;
  readonly signal: AbortSignal | undefined;
}): Promise<WatchTerminalScreenResult> {
  const { target, terminalId } = params;
  if (target === null || target.hcAddress === null) return { ok: false, code: "TERMINAL_NOT_FOUND", terminalId };
  if (
    (target.machineInfo.machineCode !== LOCAL_MACHINE_CODE && !target.machineInfo.machineConnected) ||
    !canAttachTerminal(params.herdrClient)
  ) {
    return { ok: false, code: "MACHINE_UNREACHABLE", machineCode: target.machineInfo.machineCode };
  }
  if (isSignalAborted(params.signal)) return { ok: true, stream: createStaticEventIterator([]) };
  const interactive = params.cols !== undefined && params.rows !== undefined;
  let session: HerdrAttachSession;
  try {
    session = await callHerdrAttach(params.herdrClient, {
      terminal: target.hcAddress,
      ...(interactive ? { cols: params.cols, rows: params.rows } : {}),
    });
  } catch (err: unknown) {
    return mapAttachError({ err, target, hcAddress: target.hcAddress, terminalId, herdrClient: params.herdrClient });
  }
  if (isSignalAborted(params.signal)) {
    session.close();
    return { ok: true, stream: createStaticEventIterator([]) };
  }
  const initCols = clampStreamDimension(session.cols ?? (interactive ? params.cols : target.terminal?.cols), DEFAULT_STREAM_COLS);
  const initRows = clampStreamDimension(session.rows ?? (interactive ? params.rows : target.terminal?.rows), DEFAULT_STREAM_ROWS);
  const streamId = interactive ? randomUUID() : undefined;
  const liveStream = new LiveTerminalScreenStream({
    session, initCols, initRows, signal: params.signal,
    ...(streamId !== undefined ? { streamId, onDispose: () => { params.registry?.unregister(streamId); } } : {}),
  });
  if (streamId !== undefined) {
    params.registry?.register({
      streamId, terminalId, hcAddress: target.hcAddress, deviceId: params.deviceId ?? null, session,
      notifyResize: (cols, rows) => { liveStream.notifyResize(cols, rows); },
      close: () => { liveStream.close(); },
      isClosed: () => liveStream.isClosed(),
    });
  }
  return { ok: true, stream: liveStream.toAsyncIterator() };
}
