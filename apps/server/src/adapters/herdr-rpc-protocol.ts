import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import type { ServerLogger } from "./logger.ts";

const JsonRpcErrorSchema = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional(),
});

const JsonRpcMessageSchema = z.object({
  jsonrpc: z.literal("2.0").optional(),
  id: z.union([z.number().int(), z.string()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: JsonRpcErrorSchema.optional(),
});

export type JsonRpcMessage = z.infer<typeof JsonRpcMessageSchema>;

const DISPATCH_RPC_METHODS = new Set<string>([
  "terminal.send",
  "terminal.run",
  "terminal.keys",
  "terminal.kill",
  "terminal.rm",
  "doc.set",
  "file.write",
]);

export class HerdrDispatchDeniedError extends Error {
  readonly method: string;

  constructor(method: string, reason?: string) {
    super(
      reason !== undefined
        ? `herdr dispatch method "${method}" denied: ${reason}`
        : `herdr dispatch method "${method}" is denied on non-dispatch connection`,
    );
    this.name = "HerdrDispatchDeniedError";
    this.method = method;
  }
}

export function assertHerdrRpcMethodAllowed(
  method: string,
  allowDispatch: boolean,
): void {
  if (!allowDispatch && DISPATCH_RPC_METHODS.has(method)) {
    throw new HerdrDispatchDeniedError(method);
  }
}

export class HerdrRpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data: unknown) {
    super(`herdr-core RPC error (${String(code)}): ${message}`);
    this.name = "HerdrRpcError";
    this.code = code;
    this.data = data;
  }
}

export interface HerdrNotification {
  readonly method: string;
  readonly params: unknown;
}

export interface HerdrConnectionOptions {
  readonly bin: string;
  readonly args?: readonly string[];
  readonly label: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly logger: ServerLogger;
  readonly onNotification?: (notification: HerdrNotification) => void;
  readonly onClose?: (reason: string) => void;
}

export interface HerdrConnection {
  call<T>(
    method: string,
    params: Record<string, unknown>,
    resultSchema: z.ZodType<T>,
    timeoutMs?: number,
  ): Promise<T>;
  isClosed(): boolean;
  close(): Promise<void>;
}

export type ParseLineOutcome =
  | { readonly ok: true; readonly message: JsonRpcMessage }
  | { readonly ok: false; readonly reason: string };

export function parseIncomingLine(line: string): ParseLineOutcome {
  try {
    return { ok: true, message: parseJson(line, JsonRpcMessageSchema) };
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, reason };
  }
}
