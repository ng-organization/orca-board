/**
 * Screen reads run on connections of their own. A connection runs one command at a time, so a
 * terminal that does not answer would otherwise hold back every call queued behind its read.
 */
import { callReadTerminalScreen } from "./herdr-actions.ts";
import { HerdrRpcError } from "./herdr-rpc-protocol.ts";
import type { HerdrConnection } from "./herdr-rpc-protocol.ts";
import type { HerdrReadParams, HerdrReadResult } from "./herdr-types.ts";

class HerdrScreenConnections {
  private readonly open: () => HerdrConnection;
  private readonly idle: HerdrConnection[] = [];

  constructor(open: () => HerdrConnection) {
    this.open = open;
  }

  private take(): HerdrConnection {
    let conn = this.idle.pop();
    while (conn?.isClosed() === true) conn = this.idle.pop();
    return conn ?? this.open();
  }

  async read(params: HerdrReadParams): Promise<HerdrReadResult> {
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
}

/** A connection is reused once its read is answered; there are as many as reads that overlap. */
export function createHerdrScreenReader(open: () => HerdrConnection): (params: HerdrReadParams) => Promise<HerdrReadResult> {
  const connections = new HerdrScreenConnections(open);
  return (params) => connections.read(params);
}
