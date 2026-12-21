import {
  MAX_IMAGE_UPLOAD_BYTES,
  type AgentId,
  type ConversationEvent,
  type Segment5BoardEvent,
  type SendTerminalScreenInput,
  type SendTerminalScreenOutput,
} from "@orca-board/contract";
import { ORPCError, ValidationError, withEventMeta } from "@orpc/server";
import type { AgentActionError } from "../service/agent-action-service.ts";
import type { AuthenticatedCredential } from "../service/auth-service.ts";
import type {
  BoardService,
  PinTerminalResult,
  ReadTerminalScreenResult,
  RenameAgentResult,
} from "../service/board-service.ts";
import type { ConversationErrorResult, ConversationService } from "../service/conversation-service.ts";

export function buildOrpcError(
  code: string,
  status: number,
  params: Readonly<Record<string, unknown>>,
  retryable: boolean,
  aiHint: string,
): ORPCError<string, unknown> {
  return new ORPCError(code, {
    status,
    message: code,
    data: { params, retryable, aiHint },
  });
}

export function throwConversationError(err: ConversationErrorResult): never {
  switch (err.code) {
    case "FORBIDDEN":
      throw buildOrpcError("FORBIDDEN", 403, { identity: err.identity, procedure: err.procedure }, false, "request_owner_action");
    case "AGENT_NOT_FOUND":
      throw buildOrpcError("AGENT_NOT_FOUND", 404, { agentId: err.agentId }, false, "verify_agent_id");
    case "CONVERSATION_SESSION_NOT_FOUND":
      throw buildOrpcError("CONVERSATION_SESSION_NOT_FOUND", 404, { agentId: err.agentId, sessionId: err.sessionId }, false, "verify_session_id");
    case "CONVERSATION_OUTPUT_NOT_FOUND":
      throw buildOrpcError("CONVERSATION_OUTPUT_NOT_FOUND", 404, { agentId: err.agentId, outputId: err.outputId }, false, "verify_output_id");
    case "CONVERSATION_LOCATE_TEMPORARILY_UNAVAILABLE":
      throw buildOrpcError("CONVERSATION_LOCATE_TEMPORARILY_UNAVAILABLE", 503, { agentId: err.agentId }, true, "retry_with_backoff");
    case "INVALID_CURSOR":
      throw buildOrpcError("INVALID_CURSOR", 400, { field: err.field }, false, "reset_cursor");
    case "MACHINE_UNREACHABLE":
      throw buildOrpcError("MACHINE_UNREACHABLE", 503, { machineCode: err.machineCode }, true, "retry_with_backoff");
    case "MACHINE_BUSY_TIMEOUT":
      throw buildOrpcError("MACHINE_BUSY_TIMEOUT", 503, { machineCode: err.machineCode }, true, "retry_with_backoff");
  }
}

export function throwAgentActionError(err: AgentActionError): never {
  switch (err.code) {
    case "AGENT_NOT_FOUND":
      throw buildOrpcError("AGENT_NOT_FOUND", 404, { agentId: err.agentId }, false, "verify_agent_id");
    case "AGENT_STATUS_NOT_SENDABLE":
      throw buildOrpcError(
        "AGENT_STATUS_NOT_SENDABLE",
        409,
        {
          agentId: err.agentId,
          currentStatus: err.currentStatus,
          ...(err.expectedStatus !== undefined ? { expectedStatus: err.expectedStatus } : {}),
          ...(err.waitingKind !== undefined ? { waitingKind: err.waitingKind } : {}),
        },
        false,
        "wait_for_sendable_status",
      );
    case "AGENT_NOT_RUNNING":
      throw buildOrpcError("AGENT_NOT_RUNNING", 409, { agentId: err.agentId, currentStatus: err.currentStatus }, false, "verify_agent_status");
    case "TERMINAL_NOT_READY":
      throw buildOrpcError("TERMINAL_NOT_READY", 503, { agentId: err.agentId, retryAfterMs: err.retryAfterMs }, true, "retry_with_backoff");
    case "IMAGE_ATTACHMENT_NOT_FOUND":
      throw buildOrpcError("IMAGE_ATTACHMENT_NOT_FOUND", 404, { imageId: err.imageId }, false, "reupload_image");
    case "IMAGE_TOO_LARGE":
      throw buildOrpcError("IMAGE_TOO_LARGE", 413, { maxBytes: err.maxBytes }, false, "shrink_image");
    case "UNSUPPORTED_IMAGE_TYPE":
      throw buildOrpcError("UNSUPPORTED_IMAGE_TYPE", 415, err.mimeType !== undefined ? { mimeType: err.mimeType } : {}, false, "convert_image_type");
    case "MACHINE_UNREACHABLE":
      throw buildOrpcError("MACHINE_UNREACHABLE", 503, { machineCode: err.machineCode }, true, "retry_with_backoff");
  }
}

export function throwReadTerminalError(
  err: Exclude<ReadTerminalScreenResult, { readonly ok: true }>,
): never {
  if (err.code === "TERMINAL_NOT_FOUND") {
    throw new ORPCError("TERMINAL_NOT_FOUND", {
      status: 404,
      message: "TERMINAL_NOT_FOUND",
      data: { params: { terminalId: err.terminalId }, retryable: false, aiHint: "verify_terminal_id" },
    });
  }
  throw new ORPCError("MACHINE_UNREACHABLE", {
    status: 503,
    message: "MACHINE_UNREACHABLE",
    data: { params: { machineCode: err.machineCode }, retryable: true, aiHint: "retry_with_backoff" },
  });
}

export function throwRenameAgentError(
  err: Exclude<RenameAgentResult, { readonly ok: true }>,
): never {
  switch (err.code) {
    case "AGENT_NOT_FOUND":
      throw buildOrpcError("AGENT_NOT_FOUND", 404, { agentId: err.agentId }, false, "verify_agent_id");
    case "MACHINE_UNREACHABLE":
      throw buildOrpcError("MACHINE_UNREACHABLE", 503, { machineCode: err.machineCode }, true, "retry_with_backoff");
    case "INVALID_INPUT":
      throw buildOrpcError("INVALID_INPUT", 400, { field: err.field }, false, "fix_input");
    case "BACKEND_UNAVAILABLE":
      throw buildOrpcError("BACKEND_UNAVAILABLE", 503, {}, true, "retry_with_backoff");
  }
}

export function throwPinTerminalError(
  err: Exclude<PinTerminalResult, { readonly ok: true }>,
): never {
  switch (err.code) {
    case "TERMINAL_NOT_FOUND":
      throw buildOrpcError("TERMINAL_NOT_FOUND", 404, { terminalId: err.terminalId }, false, "verify_terminal_id");
    case "MACHINE_UNREACHABLE":
      throw buildOrpcError("MACHINE_UNREACHABLE", 503, { machineCode: err.machineCode }, true, "retry_with_backoff");
    case "BACKEND_UNAVAILABLE":
      throw buildOrpcError("BACKEND_UNAVAILABLE", 503, {}, true, "retry_with_backoff");
  }
}

function readIssueCode(issue: unknown): string | null {
  if (typeof issue !== "object" || issue === null || !("code" in issue)) {
    return null;
  }
  return typeof issue.code === "string" ? issue.code : null;
}

export function mapSegment3ValidationError(
  cause: ValidationError,
  field: string | undefined,
): ORPCError<string, unknown> | null {
  const first = cause.issues[0];
  const msg = first?.message.toLowerCase() ?? "";
  const code = readIssueCode(first);
  if (field === "beforeCursor" || field === "cursor") {
    return buildOrpcError("INVALID_CURSOR", 400, { field }, false, "reset_cursor");
  }
  if (field === "file") {
    if (
      code === "too_big" ||
      msg.includes("too big") ||
      msg.includes("less than") ||
      msg.includes("8388608")
    ) {
      return buildOrpcError(
        "IMAGE_TOO_LARGE",
        413,
        { maxBytes: MAX_IMAGE_UPLOAD_BYTES },
        false,
        "shrink_image",
      );
    }
    if (
      code === "invalid_value" ||
      msg.includes("mime") ||
      msg.includes("image/") ||
      msg.includes("type")
    ) {
      return buildOrpcError("UNSUPPORTED_IMAGE_TYPE", 415, {}, false, "convert_image_type");
    }
  }
  return null;
}

export function requireService<T>(service: T | undefined): T {
  if (service === undefined) {
    throw buildOrpcError("BACKEND_UNAVAILABLE", 503, {}, true, "retry_with_backoff");
  }
  return service;
}

async function* wrapConversationEventStream(
  stream: AsyncGenerator<ConversationEvent, void, void>,
): AsyncGenerator<ConversationEvent, void, void> {
  for await (const event of stream) {
    yield withEventMeta(event, { id: String(event.seq) });
  }
}

export async function* wrapBoardEventStream(
  stream: AsyncGenerator<Segment5BoardEvent, void, void>,
): AsyncGenerator<Segment5BoardEvent, void, void> {
  for await (const event of stream) {
    yield withEventMeta(event, { id: String(event.seq) });
  }
}

/**
 * Opens the conversation stream eagerly so the initial tail cursor is anchored before the first read.
 * The caller owns the lease on success (wrap the result with the lease-releasing tracker); this function releases it only when it throws.
 * `return()` before the first `next()` still closes the underlying subscription.
 */
export async function openConversationEventStream(params: {
  readonly service: ConversationService | undefined;
  readonly agentId: AgentId;
  readonly afterSeq: number | undefined;
  readonly lease: { readonly signal: AbortSignal | undefined; readonly release: () => void };
}): Promise<AsyncGenerator<ConversationEvent, void, void>> {
  let res;
  try {
    res = requireService(params.service).subscribeConversation(
      params.agentId,
      params.afterSeq,
      params.lease.signal,
    );
    if (!res.ok) throwConversationError(res);
    if (res.ready !== undefined) await res.ready;
  } catch (err: unknown) {
    try {
      if (res?.ok === true) await res.stream.return();
    } finally {
      params.lease.release();
    }
    throw err;
  }
  const source = res.stream;
  const wrapped = wrapConversationEventStream(source);
  const proxy: AsyncGenerator<ConversationEvent, void, void> = {
    [Symbol.asyncIterator]: () => proxy,
    [Symbol.asyncDispose]: async () => { try { await wrapped[Symbol.asyncDispose](); } finally { await source.return(); } },
    next: (...args) => wrapped.next(...args),
    return: async (value) => { try { return await wrapped.return(value); } finally { await source.return(); } },
    throw: async (err?: unknown) => { try { return await wrapped.throw(err); } finally { await source.return(); } },
  };
  return proxy;
}

export async function dispatchTerminalScreenInput(
  boardService: BoardService,
  auth: AuthenticatedCredential,
  input: SendTerminalScreenInput,
): Promise<SendTerminalScreenOutput> {
  if (auth.origin !== "board_device" || auth.deviceId === undefined || auth.deviceId === null) {
    throw buildOrpcError(
      "BOARD_DEVICE_CREDENTIAL_REQUIRED",
      403,
      { procedure: "terminals.sendScreenInput" },
      false,
      "use_paired_board_device",
    );
  }
  if (boardService.sendTerminalScreenInput === undefined) {
    throw buildOrpcError("BACKEND_UNAVAILABLE", 503, {}, true, "retry_with_backoff");
  }
  const res = await boardService.sendTerminalScreenInput(
    input.terminalId,
    input.streamId,
    input.data,
    auth.deviceId,
  );
  if (!res.ok) {
    throwReadTerminalError(res);
  }
  return res.output;
}
