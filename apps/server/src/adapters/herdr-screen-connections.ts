/**
 * Screen reads run on connections of their own. A connection runs one command at a time, so a
 * terminal that does not answer would otherwise hold back every call queued behind its read.
 */
import { callReadTerminalScreen } from "./herdr-actions.ts";
import { HerdrRpcError } from "./herdr-rpc-protocol.ts";
import type { HerdrConnection } from "./herdr-rpc-protocol.ts";
import type { HerdrReadParams, HerdrReadResult } from "./herdr-types.ts";
import type { ServerLogger } from "./logger.ts";

interface QueuedRead {
  readonly linesKey: string;
  readonly params: HerdrReadParams;
  readonly promise: Promise<HerdrReadResult>;
  readonly resolve: (value: HerdrReadResult) => void;
  readonly reject: (err: unknown) => void;
}

interface TerminalReadSlot {
  readonly nextByLines: Map<string, QueuedRead>;
  readonly nextQueue: QueuedRead[];
}

function readLinesKey(lines: number | undefined): string {
  return lines === undefined ? "full" : String(lines);
}

function readSlotKey(params: HerdrReadParams): string {
  return params.background === true ? `${params.terminal}\0bg` : params.terminal;
}

class HerdrScreenConnections {
  private readonly open: () => HerdrConnection;
  private readonly logger: Pick<ServerLogger, "debug"> | undefined;
  private readonly idle: HerdrConnection[] = [];
  private readonly slots = new Map<string, TerminalReadSlot>();

  constructor(open: () => HerdrConnection, logger?: Pick<ServerLogger, "debug">) {
    this.open = open;
    this.logger = logger;
  }

  private closeInBackground(conn: HerdrConnection): void {
    const report = (err: unknown): void => {
      this.logger?.debug("herdr_screen_connection_close_failed", { error: err });
    };
    try {
      conn.close().catch(report);
    } catch (err: unknown) {
      report(err);
    }
  }

  private take(): HerdrConnection {
    let conn = this.idle.pop();
    while (conn?.isClosed() === true) conn = this.idle.pop();
    return conn ?? this.open();
  }

  private async readOnce(params: HerdrReadParams): Promise<HerdrReadResult> {
    const conn = this.take();
    try {
      const result = await callReadTerminalScreen(conn, params);
      this.idle.push(conn);
      return result;
    } catch (err: unknown) {
      // An unanswered command may still be running on the other end; only an answered one frees the connection.
      if (err instanceof HerdrRpcError) this.idle.push(conn);
      else this.closeInBackground(conn);
      throw err;
    }
  }

  private rejectRemaining(key: string, slot: TerminalReadSlot, err: unknown): void {
    if (this.slots.get(key) === slot) this.slots.delete(key);
    slot.nextByLines.clear();
    for (const entry of slot.nextQueue.splice(0)) {
      entry.reject(err);
    }
  }

  private async drainSlot(key: string, slot: TerminalReadSlot): Promise<void> {
    while (slot.nextQueue.length > 0) {
      const entry = slot.nextQueue.shift();
      if (entry === undefined) continue;
      // Remove before starting the RPC so callers arriving later wait for a fresh read instead of joining an in-flight one.
      if (slot.nextByLines.get(entry.linesKey) === entry) {
        slot.nextByLines.delete(entry.linesKey);
      }
      let fatal: { readonly err: unknown } | null = null;
      try {
        entry.resolve(await this.readOnce(entry.params));
      } catch (err: unknown) {
        entry.reject(err);
        if (!(err instanceof HerdrRpcError)) fatal = { err };
      }
      if (fatal !== null) {
        this.rejectRemaining(key, slot, fatal.err);
        return;
      }
    }
    if (this.slots.get(key) === slot) this.slots.delete(key);
  }

  private scheduleDrain(key: string, slot: TerminalReadSlot): void {
    this.drainSlot(key, slot).catch((err: unknown) => {
      this.rejectRemaining(key, slot, err);
    });
  }

  /**
   * Different terminals run in parallel on separate connections; a single terminal lane has at most
   * one active read and one queued follow-up per `lines` value so repeated polls of a stalled
   * terminal do not pile up subprocesses while keeping subsequent reads fresh. Background polls use
   * a separate lane so a single lost poll read never holds back interactive screen checks.
   */
  read(params: HerdrReadParams): Promise<HerdrReadResult> {
    const slotKey = readSlotKey(params);
    const existingSlot = this.slots.get(slotKey);
    if (existingSlot !== undefined) {
      const key = readLinesKey(params.lines);
      const existing = existingSlot.nextByLines.get(key);
      if (existing !== undefined) return existing.promise;
      const { promise, resolve, reject } = Promise.withResolvers<HerdrReadResult>();
      const entry: QueuedRead = { linesKey: key, params, promise, resolve, reject };
      existingSlot.nextByLines.set(key, entry);
      existingSlot.nextQueue.push(entry);
      return promise;
    }

    const slot: TerminalReadSlot = { nextByLines: new Map(), nextQueue: [] };
    this.slots.set(slotKey, slot);
    return this.readOnce(params).then(
      (result) => {
        this.scheduleDrain(slotKey, slot);
        return result;
      },
      (err: unknown) => {
        if (err instanceof HerdrRpcError) {
          this.scheduleDrain(slotKey, slot);
        } else {
          this.rejectRemaining(slotKey, slot, err);
        }
        throw err;
      },
    );
  }
}

/** A connection is reused once its read is answered; there are as many as reads that overlap. */
export function createHerdrScreenReader(
  open: () => HerdrConnection,
  logger?: Pick<ServerLogger, "debug">,
): (params: HerdrReadParams) => Promise<HerdrReadResult> {
  const connections = new HerdrScreenConnections(open, logger);
  return (params) => connections.read(params);
}
