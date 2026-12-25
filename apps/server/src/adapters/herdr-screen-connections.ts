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
  waiters: number;
}

interface TerminalReadSlot {
  readonly nextByLines: Map<string, QueuedRead>;
  readonly nextQueue: QueuedRead[];
}

function readLinesKey(lines: number | undefined): string {
  return lines === undefined ? "full" : String(lines);
}

/** Caller `timeoutMs` only bounds how long that caller waits; the RPC itself keeps the default 10s limit. */
function stripCallerTimeout(params: HerdrReadParams): HerdrReadParams {
  if (params.timeoutMs === undefined) return params;
  return {
    terminal: params.terminal,
    ...(params.lines !== undefined ? { lines: params.lines } : {}),
  };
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
      const result = await callReadTerminalScreen(conn, stripCallerTimeout(params));
      this.idle.push(conn);
      return result;
    } catch (err: unknown) {
      // An unanswered command may still be running on the other end; only an answered one frees the connection.
      if (err instanceof HerdrRpcError) this.idle.push(conn);
      else this.closeInBackground(conn);
      throw err;
    }
  }

  private rejectRemaining(terminal: string, slot: TerminalReadSlot, err: unknown): void {
    if (this.slots.get(terminal) === slot) this.slots.delete(terminal);
    slot.nextByLines.clear();
    for (const entry of slot.nextQueue.splice(0)) {
      entry.reject(err);
    }
  }

  private async drainSlot(terminal: string, slot: TerminalReadSlot): Promise<void> {
    while (slot.nextQueue.length > 0) {
      const entry = slot.nextQueue.shift();
      if (entry === undefined) continue;
      // Remove before starting the RPC so callers arriving later wait for a fresh read instead of joining an in-flight one.
      if (slot.nextByLines.get(entry.linesKey) === entry) {
        slot.nextByLines.delete(entry.linesKey);
      }
      if (entry.waiters <= 0) continue;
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
    if (this.slots.get(terminal) === slot) this.slots.delete(terminal);
  }

  private scheduleDrain(terminal: string, slot: TerminalReadSlot): void {
    this.drainSlot(terminal, slot).catch((err: unknown) => {
      this.rejectRemaining(terminal, slot, err);
    });
  }

  private dropQueuedWaiter(slot: TerminalReadSlot, entry: QueuedRead): void {
    entry.waiters -= 1;
    if (entry.waiters > 0) return;
    if (slot.nextByLines.get(entry.linesKey) === entry) {
      slot.nextByLines.delete(entry.linesKey);
    }
    const idx = slot.nextQueue.indexOf(entry);
    if (idx !== -1) slot.nextQueue.splice(idx, 1);
  }

  private waitWithOptionalDeadline(
    promise: Promise<HerdrReadResult>,
    terminal: string,
    timeoutMs: number | undefined,
    onTimeout?: () => void,
  ): Promise<HerdrReadResult> {
    if (timeoutMs === undefined) return promise;
    return new Promise<HerdrReadResult>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        onTimeout?.();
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
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(result);
          }
        },
        (err: unknown) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(err instanceof Error ? err : new Error(String(err)));
          }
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
      const existing = existingSlot.nextByLines.get(key);
      if (existing !== undefined) {
        existing.waiters += 1;
        return this.waitWithOptionalDeadline(
          existing.promise,
          params.terminal,
          params.timeoutMs,
          () => { this.dropQueuedWaiter(existingSlot, existing); },
        );
      }
      const { promise, resolve, reject } = Promise.withResolvers<HerdrReadResult>();
      const entry: QueuedRead = {
        linesKey: key,
        params: stripCallerTimeout(params),
        promise,
        resolve,
        reject,
        waiters: 1,
      };
      existingSlot.nextByLines.set(key, entry);
      existingSlot.nextQueue.push(entry);
      return this.waitWithOptionalDeadline(
        promise,
        params.terminal,
        params.timeoutMs,
        () => { this.dropQueuedWaiter(existingSlot, entry); },
      );
    }

    const slot: TerminalReadSlot = { nextByLines: new Map(), nextQueue: [] };
    this.slots.set(params.terminal, slot);
    const inFlight = this.readOnce(params).then(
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
    return this.waitWithOptionalDeadline(inFlight, params.terminal, params.timeoutMs);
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
