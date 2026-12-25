/**
 * Screen reads run on connections of their own. A connection runs one command at a time, so a
 * terminal that does not answer would otherwise hold back every call queued behind its read.
 */
import { callReadTerminalScreen } from "./herdr-actions.ts";
import { HerdrRpcError } from "./herdr-rpc-protocol.ts";
import type { HerdrConnection } from "./herdr-rpc-protocol.ts";
import type { HerdrReadParams, HerdrReadResult } from "./herdr-types.ts";

interface QueuedRead {
  readonly params: HerdrReadParams;
  readonly promise: Promise<HerdrReadResult>;
  readonly resolve: (value: HerdrReadResult) => void;
  readonly reject: (err: unknown) => void;
}

interface TerminalReadSlot {
  readonly nextByLines: Map<string, QueuedRead>;
  readonly nextOrder: string[];
}

function readLinesKey(lines: number | undefined): string {
  return lines === undefined ? "full" : String(lines);
}

class HerdrScreenConnections {
  private readonly open: () => HerdrConnection;
  private readonly idle: HerdrConnection[] = [];
  private readonly slots = new Map<string, TerminalReadSlot>();

  constructor(open: () => HerdrConnection) {
    this.open = open;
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
      else await conn.close();
      throw err;
    }
  }

  private rejectRemaining(terminal: string, slot: TerminalReadSlot, err: unknown): void {
    this.slots.delete(terminal);
    for (const key of slot.nextOrder.splice(0)) {
      const entry = slot.nextByLines.get(key);
      slot.nextByLines.delete(key);
      entry?.reject(err);
    }
  }

  private async drainSlot(terminal: string, slot: TerminalReadSlot): Promise<void> {
    while (slot.nextOrder.length > 0) {
      const key = slot.nextOrder.shift();
      if (key === undefined) continue;
      const entry = slot.nextByLines.get(key);
      // Remove before starting the RPC so callers arriving later wait for a fresh read instead of joining an in-flight one.
      slot.nextByLines.delete(key);
      if (entry === undefined) continue;
      let fatal: { readonly err: unknown } | null = null;
      try {
        entry.resolve(await this.readOnce(entry.params));
      } catch (err: unknown) {
        entry.reject(err);
        if (!(err instanceof HerdrRpcError)) fatal = { err };
      }
      if (fatal !== null) {
        this.rejectRemaining(terminal, slot, fatal.err);
        return;
      }
    }
    this.slots.delete(terminal);
  }

  private scheduleDrain(terminal: string, slot: TerminalReadSlot): void {
    this.drainSlot(terminal, slot).catch((err: unknown) => {
      this.rejectRemaining(terminal, slot, err);
    });
  }

  private waitWithOptionalDeadline(
    promise: Promise<HerdrReadResult>,
    terminal: string,
    timeoutMs: number | undefined,
  ): Promise<HerdrReadResult> {
    if (timeoutMs === undefined) return promise;
    return new Promise<HerdrReadResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          Object.assign(
            new Error(`herdr RPC timeout after ${String(timeoutMs)}ms waiting for screen:${terminal}`),
            { code: "timeout" },
          ),
        );
      }, timeoutMs);
      timer.unref();
      promise.then(
        (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        (err: unknown) => {
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        },
      );
    });
  }

  /**
   * Different terminals run in parallel on separate connections; a single terminal has at most one
   * active read and one queued follow-up per `lines` value so repeated polls of a stalled terminal
   * do not pile up subprocesses while keeping subsequent reads fresh.
   */
  read(params: HerdrReadParams): Promise<HerdrReadResult> {
    const existingSlot = this.slots.get(params.terminal);
    if (existingSlot !== undefined) {
      const key = readLinesKey(params.lines);
      const queued = existingSlot.nextByLines.get(key);
      if (queued !== undefined) {
        return this.waitWithOptionalDeadline(queued.promise, params.terminal, params.timeoutMs);
      }
      const { promise, resolve, reject } = Promise.withResolvers<HerdrReadResult>();
      existingSlot.nextByLines.set(key, { params, promise, resolve, reject });
      existingSlot.nextOrder.push(key);
      return this.waitWithOptionalDeadline(promise, params.terminal, params.timeoutMs);
    }

    const slot: TerminalReadSlot = { nextByLines: new Map(), nextOrder: [] };
    this.slots.set(params.terminal, slot);
    return this.readOnce(params).then(
      (result) => {
        this.scheduleDrain(params.terminal, slot);
        return result;
      },
      (err: unknown) => {
        if (err instanceof HerdrRpcError) {
          this.scheduleDrain(params.terminal, slot);
        } else {
          this.rejectRemaining(params.terminal, slot, err);
        }
        throw err;
      },
    );
  }
}

/** A connection is reused once its read is answered; there are as many as reads that overlap. */
export function createHerdrScreenReader(open: () => HerdrConnection): (params: HerdrReadParams) => Promise<HerdrReadResult> {
  const connections = new HerdrScreenConnections(open);
  return (params) => connections.read(params);
}
