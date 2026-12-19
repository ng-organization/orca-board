import {
  HERDR_FRAME_AUTOMATIC_INPUT,
  HERDR_FRAME_CLOSE,
  HERDR_FRAME_CREDIT,
  HERDR_FRAME_DATA,
  HERDR_FRAME_RESIZE,
  decodeHerdrResizePayload,
  encodeHerdrFrame,
  encodeHerdrResizePayload,
  type HerdrDecodedFrame,
} from "../adapters/herdr-framed-protocol.ts";
import {
  sendResizeFrame,
  type FakeAttachCloseCause,
  type FakeClientState,
  type FakeHerdrAttachRecord,
  type FakeHerdrServerOptions,
} from "./fake-herdr-protocol.ts";

const INITIAL_CREDIT_BYTES = 256 * 1024;
const DROP_BACKLOG_BYTES = 4 * 1024 * 1024;
const MAX_DATA_FRAME_BYTES = 64 * 1024;

interface AttachChannelState extends FakeHerdrAttachRecord {
  readonly client: FakeClientState;
  readonly channel: number;
  readonly observe: boolean;
  readonly resizeNotifications: boolean;
  cols: number;
  rows: number;
  activeOrder: number;
  credit: number;
  queue: Buffer[];
  queued: number;
}

interface AttachManagerCallbacks {
  readonly onTerminalResized: (terminalId: string, cols: number, rows: number, fromClientFrame: boolean) => void;
  readonly onStep: () => void;
}

function toBuffer(data: Uint8Array | string): Buffer {
  return typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
}

export class FakeHerdrAttachManager {
  private readonly options: FakeHerdrServerOptions;
  private readonly callbacks: AttachManagerCallbacks;
  private readonly history: AttachChannelState[] = [];
  private readonly frozen = new Set<string>();
  private nextActiveOrder = 1;

  constructor(options: FakeHerdrServerOptions, callbacks: AttachManagerCallbacks) {
    this.options = options;
    this.callbacks = callbacks;
  }

  openAttach(params: {
    readonly client: FakeClientState;
    readonly channel: number;
    readonly terminalId: string;
    readonly rawParams: Readonly<Record<string, unknown>>;
    readonly observe: boolean;
    readonly resizeNotifications: boolean;
    readonly cols: number;
    readonly rows: number;
    readonly resized: boolean;
  }): () => void {
    const entry: AttachChannelState = {
      client: params.client,
      channel: params.channel,
      terminal: params.terminalId,
      params: { ...params.rawParams },
      observe: params.observe,
      resizeNotifications: params.resizeNotifications,
      cols: params.cols,
      rows: params.rows,
      activeOrder: params.observe ? 0 : this.nextActiveOrder++,
      credit: INITIAL_CREDIT_BYTES,
      queue: [],
      queued: 0,
      dataSent: 0,
      closedBy: null,
    };
    this.history.push(entry);
    return () => {
      if (params.resized) {
        this.callbacks.onTerminalResized(params.terminalId, params.cols, params.rows, false);
      } else if (params.resizeNotifications) {
        sendResizeFrame(params.client, params.channel, params.cols, params.rows);
      }
      const initial = this.options.initialAttachOutput?.(params.terminalId) ?? null;
      if (initial !== null) this.enqueue(entry, toBuffer(initial));
    };
  }

  handleFrame(client: FakeClientState, frame: HerdrDecodedFrame): void {
    const entry = this.findOpenChannel(client, frame.channel);
    if (entry === undefined) return;
    if (frame.kind === HERDR_FRAME_DATA || frame.kind === HERDR_FRAME_AUTOMATIC_INPUT) {
      this.options.onAttachInput?.(entry.terminal, new Uint8Array(frame.payload));
      this.callbacks.onStep();
      return;
    }
    if (frame.kind === HERDR_FRAME_CREDIT) {
      if (frame.payload.length >= 4) {
        entry.credit += frame.payload.readUInt32LE(0);
        this.flush(entry);
      }
      this.callbacks.onStep();
      return;
    }
    if (frame.kind === HERDR_FRAME_RESIZE) {
      this.handleResizeFrame(entry, frame.payload);
      this.callbacks.onStep();
      return;
    }
    if (frame.kind === HERDR_FRAME_CLOSE) {
      this.finishAttach(entry, "client");
      if (!client.socket.destroyed) {
        client.socket.write(encodeHerdrFrame(frame.channel, HERDR_FRAME_CLOSE, Buffer.alloc(0)));
      }
      this.callbacks.onStep();
    }
  }

  onClientClosed(client: FakeClientState): void {
    for (const entry of this.history) {
      if (entry.client === client && entry.closedBy === null) {
        this.finishAttach(entry, "connection");
      }
    }
  }

  broadcastResize(terminalId: string, cols: number, rows: number): void {
    const payload = encodeHerdrResizePayload(cols, rows);
    for (const entry of this.openFor(terminalId)) {
      if (entry.resizeNotifications && !entry.client.socket.destroyed) {
        entry.client.socket.write(encodeHerdrFrame(entry.channel, HERDR_FRAME_RESIZE, payload));
      }
    }
  }

  enqueueScreenOutput(terminalId: string, data: Uint8Array | string): void {
    const payload = toBuffer(data);
    for (const entry of this.openFor(terminalId)) {
      this.enqueue(entry, payload);
    }
  }

  setFrozen(terminalId: string, frozen: boolean): void {
    if (frozen) {
      this.frozen.add(terminalId);
      return;
    }
    this.frozen.delete(terminalId);
    for (const entry of this.openFor(terminalId)) this.flush(entry);
  }

  closeTerminalAttaches(terminalId: string, reasonPayload: Buffer): void {
    for (const entry of this.openFor(terminalId)) {
      entry.closedBy = "core";
      entry.queue = [];
      entry.queued = 0;
      if (!entry.client.socket.destroyed) {
        entry.client.socket.write(encodeHerdrFrame(entry.channel, HERDR_FRAME_CLOSE, reasonPayload));
      }
    }
  }

  getAttaches(terminalId: string): readonly FakeHerdrAttachRecord[] {
    return this.history.filter((entry) => entry.terminal === terminalId);
  }

  private findOpenChannel(client: FakeClientState, channel: number): AttachChannelState | undefined {
    return this.history.find((entry) => entry.client === client && entry.channel === channel && entry.closedBy === null);
  }

  private openFor(terminalId: string): AttachChannelState[] {
    return this.history.filter((entry) => entry.terminal === terminalId && entry.closedBy === null);
  }

  private handleResizeFrame(entry: AttachChannelState, payload: Buffer): void {
    if (entry.observe) return;
    const dims = decodeHerdrResizePayload(payload);
    if (dims === null) return;
    entry.cols = dims.cols;
    entry.rows = dims.rows;
    entry.activeOrder = this.nextActiveOrder++;
    this.callbacks.onTerminalResized(entry.terminal, dims.cols, dims.rows, true);
  }

  private finishAttach(entry: AttachChannelState, cause: FakeAttachCloseCause): void {
    entry.closedBy = cause;
    entry.queue = [];
    entry.queued = 0;
    if (entry.observe || this.options.restoreSizeOnDetach === undefined) return;
    let latest: AttachChannelState | undefined;
    for (const candidate of this.openFor(entry.terminal)) {
      if (!candidate.observe && (latest === undefined || candidate.activeOrder > latest.activeOrder)) {
        latest = candidate;
      }
    }
    const next = latest ?? this.options.restoreSizeOnDetach;
    this.callbacks.onTerminalResized(entry.terminal, next.cols, next.rows, false);
  }

  private enqueue(entry: AttachChannelState, bytes: Buffer): void {
    entry.queue.push(bytes);
    entry.queued += bytes.length;
    if (entry.queued > DROP_BACKLOG_BYTES && this.options.backlogRedraw !== undefined) {
      const screen = toBuffer(this.options.backlogRedraw(entry.terminal));
      entry.queue = [screen];
      entry.queued = screen.length;
    }
    this.flush(entry);
  }

  private flush(entry: AttachChannelState): void {
    if (this.frozen.has(entry.terminal)) return;
    while (entry.closedBy === null && !entry.client.socket.destroyed && entry.credit > 0 && entry.queue.length > 0) {
      const head = entry.queue[0] ?? Buffer.alloc(0);
      const n = Math.min(entry.credit, head.length, MAX_DATA_FRAME_BYTES);
      entry.client.socket.write(encodeHerdrFrame(entry.channel, HERDR_FRAME_DATA, head.subarray(0, n)));
      if (n < head.length) entry.queue[0] = head.subarray(n);
      else entry.queue.shift();
      entry.queued -= n;
      entry.credit -= n;
      entry.dataSent += n;
    }
    this.callbacks.onStep();
  }
}
