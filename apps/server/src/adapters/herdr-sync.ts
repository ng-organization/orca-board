import { failureCode } from "./failure-code.ts";
import type { HerdrConnection } from "./herdr-rpc-protocol.ts";
import {
  HerdrHelloResultSchema,
  type HerdrCoreInfo,
  type HerdrListResult,
  type HerdrSnapshotPayload,
  type HerdrTerminal,
} from "./herdr-types.ts";
import type { ServerLogger } from "./logger.ts";

export type LocalCoreFetchResult =
  | { readonly ok: true; readonly core: HerdrCoreInfo }
  | { readonly ok: false; readonly reason: string };

/** Why connecting failed. Stopping the client also breaks a connect in progress, which is no fault of herdr-core. */
export function connectFailureReason(err: unknown, clientStopped: boolean): string {
  return clientStopped ? "client_stopped" : failureCode(err);
}

/**
 * Fetches local core identity via the RPC connection (never the subscribed
 * events connection, which switches to notification-only mode after
 * `events.subscribe`). Logs a visible warning when unavailable.
 */
export async function fetchLocalCoreInfo(
  rpcConn: HerdrConnection,
  timeoutMs: number,
  logger: ServerLogger,
): Promise<LocalCoreFetchResult> {
  try {
    const hello = await rpcConn.call(
      "hello",
      {},
      HerdrHelloResultSchema,
      timeoutMs,
    );
    return { ok: true, core: hello.core };
  } catch (err: unknown) {
    const reason = failureCode(err);
    logger.warn("herdr_hello_unavailable", { reason });
    return { ok: false, reason };
  }
}

export function buildConnectedSnapshot(params: {
  readonly source: "initial" | "reconnect";
  readonly seq: number;
  readonly terminals: readonly HerdrTerminal[];
  readonly listResult: HerdrListResult;
  readonly helloResult: LocalCoreFetchResult;
  readonly listDurationMs: number;
  readonly logger: ServerLogger;
}): HerdrSnapshotPayload {
  params.logger.info("herdr_connected", {
    source: params.source,
    seq: params.seq,
    terminalCount: params.terminals.length,
    machineCount: params.listResult.machines.length,
    listDurationMs: params.listDurationMs,
  });
  return {
    source: params.source,
    seq: params.seq,
    terminals: params.terminals,
    machines: params.listResult.machines,
    ...(params.helloResult.ok ? { localCore: params.helloResult.core } : {}),
    listDurationMs: params.listDurationMs,
  };
}
