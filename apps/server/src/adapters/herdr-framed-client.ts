import { parseJson } from "@orca-board/contract";
import type { z } from "zod";
import { failureCode } from "./failure-code.ts";
import { HerdrFramedChannelRouter } from "./herdr-framed-channels.ts";
import {
  FramedAttachResultSchema,
  FramedHelloResultSchema,
  FramedRpcMessageSchema,
  FramedTerminalPingSchema,
  HERDR_FRAME_CLOSE,
  HERDR_FRAME_CREDIT,
  HERDR_FRAME_DATA,
  HERDR_FRAME_RESIZE,
  HerdrFramedParser,
  assertAllowedReadOnlyFrame,
  encodeHerdrCreditPayload,
  encodeHerdrFrame,
  encodeHerdrResizePayload,
  type HerdrDecodedFrame,
} from "./herdr-framed-protocol.ts";
import type {
  HerdrAttachObserveParams,
  HerdrAttachParams,
  HerdrAttachSession,
  HerdrFramedTerminalSyncResult,
} from "./herdr-types.ts";
import type { ServerLogger } from "./logger.ts";

const RPC_CALL_TIMEOUT_MS = 10_000;
const DEFAULT_OBSERVE_COLS = 80;
const DEFAULT_OBSERVE_ROWS = 24;
const DEFAULT_OBSERVE_HISTORY = 500;

interface PendingFramedRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer: NodeJS.Timeout;
}

export interface FramedTransportHandle {
  write(chunk: Buffer | string): void;
  close(): Promise<void>;
}

interface FramedTransportCallbacks {
  readonly onStdout: (chunk: Buffer) => void;
  readonly onStderr: (bytes: number) => void;
  readonly onDisconnect: (reason: string) => void;
}

export interface HerdrFramedClientOptions {
  readonly openTransport: (callbacks: FramedTransportCallbacks) => FramedTransportHandle;
  readonly createRpcError: (code: number, message: string, data: unknown) => Error;
  readonly assertMethodAllowed: (method: string) => void;
  readonly logger: ServerLogger;
  readonly onClose?: (reason: string) => void;
}

export class HerdrFramedClient {
  private readonly options: HerdrFramedClientOptions;
  private readonly transport: FramedTransportHandle;
  private readonly parser: HerdrFramedParser;
  private readonly channels = new HerdrFramedChannelRouter();
  private readonly pending = new Map<number, PendingFramedRpc>();
  private readonly helloPromise: Promise<void>;
  private helloResolve: (() => void) | null = null;
  private helloReject: ((err: Error) => void) | null = null;
  private helloTimer: NodeJS.Timeout | null = null;
  private transportClosePromise: Promise<void> | null = null;
  private nextId = 1;
  private closed = false;
  private disconnectReason: string | null = null;
  private closeNotified = false;

  constructor(options: HerdrFramedClientOptions) {
    this.options = options;
    this.helloPromise = new Promise<void>((resolve, reject) => {
      this.helloResolve = resolve;
      this.helloReject = reject;
    });
    this.helloPromise.catch((err: unknown) => {
      this.options.logger.debug("herdr_framed_hello_failed", { reason: failureCode(err), disconnect: this.disconnectReason });
    });
    this.parser = new HerdrFramedParser({
      onHelloLine: (line) => { this.handleHelloLine(line); },
      onFrame: (frame) => { this.handleFrame(frame); },
      onProtocolError: (reason) => { this.handleDisconnect(`protocol_error:${reason}`); },
    });
    this.transport = options.openTransport({
      onStdout: (chunk) => { this.parser.push(chunk); },
      onStderr: (bytes) => { this.options.logger.debug("herdr_framed_stderr", { bytes }); },
      onDisconnect: (reason) => { this.handleDisconnect(reason); },
    });
    this.helloTimer = setTimeout(() => {
      this.handleDisconnect("hello_timeout");
    }, RPC_CALL_TIMEOUT_MS);
    const helloLine = JSON.stringify({
      jsonrpc: "2.0",
      id: 0,
      method: "hello",
      params: { framed: true },
    });
    this.transport.write(`${helloLine}\n`);
  }

  private clearHelloTimer(): void {
    if (this.helloTimer === null) return;
    clearTimeout(this.helloTimer);
    this.helloTimer = null;
  }

  private triggerTransportClose(): void {
    this.transportClosePromise ??= this.transport.close().catch((err: unknown) => {
      this.options.logger.debug("herdr_framed_transport_close_failed", { reason: failureCode(err) });
    });
  }

  private settleHello(err: Error | null): void {
    this.clearHelloTimer();
    const resolve = this.helloResolve;
    const reject = this.helloReject;
    this.helloResolve = null;
    this.helloReject = null;
    if (err !== null) reject?.(err);
    else resolve?.();
  }

  private handleHelloLine(line: string): void {
    try {
      const msg = parseJson(line, FramedRpcMessageSchema);
      if (msg.error !== undefined) {
        this.settleHello(
          this.options.createRpcError(msg.error.code, msg.error.message, msg.error.data),
        );
        this.handleDisconnect("hello_error");
        return;
      }
      const parsed = FramedHelloResultSchema.safeParse(msg.result);
      if (!parsed.success || parsed.data.framed !== true) {
        this.settleHello(new Error("herdr-core did not accept framed mode"));
        this.handleDisconnect("framed_rejected");
        return;
      }
      this.settleHello(null);
    } catch (err: unknown) {
      this.settleHello(err instanceof Error ? err : new Error(String(err)));
      this.handleDisconnect("hello_parse_error");
    }
  }

  private handleFrame(frame: HerdrDecodedFrame): void {
    if (frame.channel === 0 && frame.kind === HERDR_FRAME_DATA) {
      this.handleControlFrame(frame.payload);
      return;
    }
    this.channels.handleChannelFrame(frame);
  }

  private handleControlFrame(payload: Buffer): void {
    try {
      const msg = parseJson(payload.toString("utf8"), FramedRpcMessageSchema);
      if (typeof msg.id !== "number") return;
      const entry = this.pending.get(msg.id);
      if (entry === undefined) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error !== undefined) {
        entry.reject(
          this.options.createRpcError(msg.error.code, msg.error.message, msg.error.data),
        );
        return;
      }
      entry.resolve(msg.result);
    } catch (err: unknown) {
      this.options.logger.warn("herdr_framed_control_parse_failed", { reason: failureCode(err) });
    }
  }

  private handleDisconnect(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.disconnectReason = reason;
    this.settleHello(new Error(`herdr framed connection closed before hello: ${reason}`));
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`herdr framed connection closed: ${reason}`));
      this.pending.delete(id);
    }
    this.channels.disconnectAll();
    if (!this.closeNotified) {
      this.closeNotified = true;
      this.options.onClose?.(reason);
    }
    this.triggerTransportClose();
  }

  private sendFrame(channel: number, kind: number, payload: Buffer): void {
    assertAllowedReadOnlyFrame(channel, kind);
    if (!this.closed) {
      this.transport.write(encodeHerdrFrame(channel, kind, payload));
    }
  }

  private sendCredit(channel: number, bytes: number): void {
    if (bytes > 0 && !this.closed) {
      this.sendFrame(channel, HERDR_FRAME_CREDIT, encodeHerdrCreditPayload(bytes));
    }
  }

  private sendResize(channel: number, cols: number, rows: number): void {
    if (this.closed) throw new Error("herdr framed client is closed");
    this.sendFrame(channel, HERDR_FRAME_RESIZE, encodeHerdrResizePayload(cols, rows));
  }

  private sendInput(channel: number, payload: Buffer): void {
    if (this.closed) throw new Error("herdr framed client is closed");
    if (channel <= 0) throw new Error("Interactive input requires a non-zero attach channel");
    if (payload.length > 0) {
      this.transport.write(encodeHerdrFrame(channel, HERDR_FRAME_DATA, payload));
    }
  }

  private async call<T>(
    method: string,
    params: Record<string, unknown>,
    schema: z.ZodType<T>,
    disconnectOnFailure = true,
  ): Promise<T> {
    this.options.assertMethodAllowed(method);
    await this.helloPromise;
    if (this.closed) throw new Error("herdr framed client is closed");
    const id = this.nextId;
    this.nextId += 1;
    const payload = Buffer.from(
      JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      "utf8",
    );
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`herdr framed RPC timeout: ${method}`));
        if (disconnectOnFailure) this.handleDisconnect(`rpc_timeout:${method}`);
      }, RPC_CALL_TIMEOUT_MS);
      this.pending.set(id, {
        timer,
        resolve: (raw: unknown): void => {
          const parsed = schema.safeParse(raw);
          if (!parsed.success) {
            reject(new Error(`Invalid herdr framed RPC result for ${method}: ${parsed.error.message}`));
            if (disconnectOnFailure) this.handleDisconnect(`rpc_invalid_result:${method}`);
            return;
          }
          resolve(parsed.data);
        },
        reject,
      });
      this.sendFrame(0, HERDR_FRAME_DATA, payload);
    });
  }

  async attach(params: HerdrAttachParams): Promise<HerdrAttachSession> {
    if ((params.cols === undefined) !== (params.rows === undefined)) {
      throw new Error("cols and rows must be provided together");
    }
    const interactive = params.cols !== undefined && params.rows !== undefined;
    this.channels.beginPendingAttach();
    let attached: z.infer<typeof FramedAttachResultSchema>;
    try {
      attached = await this.call(
        "terminal.attach",
        {
          terminal: params.terminal,
          cols: interactive ? params.cols : DEFAULT_OBSERVE_COLS,
          rows: interactive ? params.rows : DEFAULT_OBSERVE_ROWS,
          history: params.history ?? DEFAULT_OBSERVE_HISTORY,
          observe: !interactive,
          resize_notifications: true,
        },
        FramedAttachResultSchema,
      );
    } catch (err: unknown) {
      this.channels.releasePendingAttach();
      throw err;
    }
    return this.channels.createAttachSession({
      channel: attached.channel,
      cols: attached.terminal.cols,
      rows: attached.terminal.rows,
      state: attached.terminal.state,
      isConnectionClosed: () => this.closed,
      sendCredit: (ch, bytes) => { this.sendCredit(ch, bytes); },
      ...(interactive
        ? {
            sendResize: (ch: number, cols: number, rows: number) => { this.sendResize(ch, cols, rows); },
            sendInput: (ch: number, data: Buffer) => { this.sendInput(ch, data); },
          }
        : {}),
      sendClose: (ch) => { this.sendFrame(ch, HERDR_FRAME_CLOSE, Buffer.alloc(0)); },
    });
  }

  attachObserve(params: HerdrAttachObserveParams): Promise<HerdrAttachSession> {
    return this.attach(params);
  }

  async pingTerminal(terminal: string): Promise<HerdrFramedTerminalSyncResult> {
    const res = await this.call("terminal.get", { terminal }, FramedTerminalPingSchema, false);
    return { cols: res.cols, rows: res.rows, state: res.state };
  }

  isClosed(): boolean {
    return this.closed;
  }

  async close(): Promise<void> {
    this.handleDisconnect("caller_closed");
    this.triggerTransportClose();
    if (this.transportClosePromise !== null) {
      await this.transportClosePromise;
    }
  }
}
