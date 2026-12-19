import { callOnDedicatedConnection } from "./herdr-actions.ts";
import type { HerdrConnection } from "./herdr-connection.ts";
import {
  HerdrDocGetResultSchema,
  HerdrFileReadResultSchema,
  HerdrWaitResultSchema,
  type HerdrDocGetParams,
  type HerdrDocGetResult,
  type HerdrFileReadParams,
  type HerdrFileReadResult,
  type HerdrWaitParams,
  type HerdrWaitResult,
} from "./herdr-cross-machine-types.ts";

const RPC_CALL_TIMEOUT_MS = 10_000;
const DEFAULT_WAIT_TIMEOUT_SECONDS = 180;
const WAIT_TIMEOUT_GRACE_MS = 15_000;

export function callGetDoc(
  rpcConn: HerdrConnection,
  params: HerdrDocGetParams,
): Promise<HerdrDocGetResult> {
  return rpcConn.call(
    "doc.get",
    {
      name: params.name,
      ...(params.on !== undefined ? { on: params.on } : {}),
    },
    HerdrDocGetResultSchema,
    RPC_CALL_TIMEOUT_MS,
  );
}

export function callReadFile(
  rpcConn: HerdrConnection,
  params: HerdrFileReadParams,
): Promise<HerdrFileReadResult> {
  return rpcConn.call(
    "file.read",
    {
      path: params.path,
      ...(params.on !== undefined ? { on: params.on } : {}),
      ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
    },
    HerdrFileReadResultSchema,
    RPC_CALL_TIMEOUT_MS,
  );
}

export function callWaitTerminal(
  openDedicated: (label: string) => HerdrConnection,
  params: HerdrWaitParams,
): Promise<HerdrWaitResult> {
  const timeoutSeconds = params.timeout ?? DEFAULT_WAIT_TIMEOUT_SECONDS;
  const timeoutMs = timeoutSeconds * 1000 + WAIT_TIMEOUT_GRACE_MS;
  return callOnDedicatedConnection(
    openDedicated,
    "wait",
    "terminal.wait",
    {
      ...(params.terminal !== undefined ? { terminal: params.terminal } : {}),
      ...(params.children !== undefined ? { children: params.children } : {}),
      ...(params.output !== undefined ? { output: params.output } : {}),
      ...(params.caller !== undefined ? { caller: params.caller } : {}),
      timeout: timeoutSeconds,
    },
    HerdrWaitResultSchema,
    timeoutMs,
  );
}
