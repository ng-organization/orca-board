import {
  HERDR_FRAME_CLOSE,
  HERDR_FRAME_DATA,
  HERDR_FRAME_RESIZE,
  decodeHerdrResizePayload,
  parseHerdrCloseReason,
  type HerdrDecodedFrame,
} from "./herdr-framed-protocol.ts";
import type { HerdrAttachSession, HerdrAttachStreamHandlers } from "./herdr-types.ts";

const MAX_EARLY_FRAMES_PER_CHANNEL = 512;

interface BufferedFrame {
  readonly kind: number;
  readonly payload: Buffer;
}

function buildInteractiveAttachWriters(params: {
  readonly channel: number;
  readonly ensureOpen: () => void;
  readonly sendResize?: (channel: number, cols: number, rows: number) => void;
  readonly sendInput?: (channel: number, data: Buffer) => void;
}): Pick<HerdrAttachSession, "sendResize" | "sendInput"> {
  const { channel, ensureOpen, sendResize, sendInput } = params;
  return {
    ...(sendResize !== undefined
      ? {
          sendResize: (cols: number, rows: number): void => {
            ensureOpen();
            sendResize(channel, cols, rows);
          },
        }
      : {}),
    ...(sendInput !== undefined
      ? {
          sendInput: (data: Buffer): void => {
            ensureOpen();
            if (data.length > 0) sendInput(channel, data);
          },
        }
      : {}),
  };
}

export class HerdrFramedChannelRouter {
  private readonly streams = new Map<number, HerdrAttachStreamHandlers>();
  private readonly earlyFrames = new Map<number, BufferedFrame[]>();
  private readonly closedChannels = new Set<number>();
  private pendingAttachCount = 0;

  beginPendingAttach(): void {
    this.pendingAttachCount += 1;
  }

  releasePendingAttach(): void {
    this.pendingAttachCount = Math.max(0, this.pendingAttachCount - 1);
    if (this.pendingAttachCount === 0) {
      this.earlyFrames.clear();
    }
  }

  handleChannelFrame(frame: HerdrDecodedFrame): void {
    const handlers = this.streams.get(frame.channel);
    if (handlers !== undefined) {
      this.deliver(frame.channel, handlers, frame.kind, frame.payload);
      return;
    }
    if (this.closedChannels.has(frame.channel)) {
      if (frame.kind === HERDR_FRAME_CLOSE) {
        this.closedChannels.delete(frame.channel);
      }
      return;
    }
    if (this.pendingAttachCount <= 0) return;
    let queue = this.earlyFrames.get(frame.channel);
    if (queue === undefined) {
      queue = [];
      this.earlyFrames.set(frame.channel, queue);
    }
    if (queue.length < MAX_EARLY_FRAMES_PER_CHANNEL) {
      queue.push({ kind: frame.kind, payload: frame.payload });
    }
  }

  registerStream(
    channel: number,
    handlers: HerdrAttachStreamHandlers,
    connectionClosed: boolean,
  ): void {
    if (connectionClosed) {
      handlers.onClose("disconnected");
      return;
    }
    this.streams.set(channel, handlers);
    const early = this.earlyFrames.get(channel);
    if (early === undefined) return;
    this.earlyFrames.delete(channel);
    for (const frame of early) {
      if (!this.streams.has(channel)) break;
      this.deliver(channel, handlers, frame.kind, frame.payload);
    }
  }

  markDetached(channel: number): void {
    this.streams.delete(channel);
    this.earlyFrames.delete(channel);
    this.closedChannels.add(channel);
  }

  disconnectAll(): void {
    this.earlyFrames.clear();
    this.closedChannels.clear();
    for (const [channel, handlers] of [...this.streams.entries()]) {
      this.streams.delete(channel);
      handlers.onClose("disconnected");
    }
  }

  createAttachSession(params: {
    readonly channel: number;
    readonly cols: number | undefined;
    readonly rows: number | undefined;
    readonly state: "live" | "finished" | undefined;
    readonly isConnectionClosed: () => boolean;
    readonly sendCredit: (channel: number, bytes: number) => void;
    readonly sendResize?: (channel: number, cols: number, rows: number) => void;
    readonly sendInput?: (channel: number, data: Buffer) => void;
    readonly sendClose: (channel: number) => void;
  }): HerdrAttachSession {
    let bound = false;
    let sessionClosed = false;
    let remoteClosed = false;
    const ensureOpen = (): void => {
      if (sessionClosed || remoteClosed || params.isConnectionClosed()) {
        throw new Error("herdr attach session is closed");
      }
    };
    return {
      cols: params.cols,
      rows: params.rows,
      state: params.state,
      bind: (handlers: HerdrAttachStreamHandlers): void => {
        if (bound || sessionClosed) return;
        bound = true;
        this.registerStream(
          params.channel,
          {
            onData: handlers.onData,
            onResize: handlers.onResize,
            onClose: (reason) => { remoteClosed = true; handlers.onClose(reason); },
          },
          params.isConnectionClosed(),
        );
        this.releasePendingAttach();
      },
      sendCredit: (bytes: number): void => {
        if (!sessionClosed && !remoteClosed) params.sendCredit(params.channel, bytes);
      },
      ...buildInteractiveAttachWriters({
        channel: params.channel,
        ensureOpen,
        ...(params.sendResize !== undefined ? { sendResize: params.sendResize } : {}),
        ...(params.sendInput !== undefined ? { sendInput: params.sendInput } : {}),
      }),
      close: (): void => {
        if (sessionClosed) return;
        sessionClosed = true;
        if (!bound) this.releasePendingAttach();
        if (!remoteClosed) {
          this.markDetached(params.channel);
          params.sendClose(params.channel);
        }
      },
    };
  }

  private deliver(
    channel: number,
    handlers: HerdrAttachStreamHandlers,
    kind: number,
    payload: Buffer,
  ): void {
    if (kind === HERDR_FRAME_DATA) {
      handlers.onData(payload);
    } else if (kind === HERDR_FRAME_RESIZE) {
      const dims = decodeHerdrResizePayload(payload);
      if (dims !== null) handlers.onResize(dims.cols, dims.rows);
    } else if (kind === HERDR_FRAME_CLOSE) {
      this.streams.delete(channel);
      handlers.onClose(parseHerdrCloseReason(payload));
    }
  }
}
