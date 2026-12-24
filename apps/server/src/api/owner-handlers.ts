import {
  OutboundMessageIdSchema,
  type AgentFilesUnavailableReason,
  type InterruptAgentInput,
  type InterruptAgentOutput,
  type LaunchAgentInput,
  type LaunchAgentOutput,
  type ListAgentFilesInput,
  type ListAgentFilesOutput,
  type ListAgentSlashCommandsInput,
  type ListAgentSlashCommandsOutput,
  type RenameAgentInput,
  type RenameAgentOutput,
  type SendAgentMessageInput,
  type SendAgentMessageOutput,
  type UploadAgentImageInput,
  type UploadAgentImageOutput,
} from "@orca-board/contract";
import { ORPCError } from "@orpc/server";
import type { AgentActionService } from "../service/agent-action-service.ts";
import type {
  AgentFilesError,
  AgentFilesService,
} from "../service/agent-files-service.ts";
import type {
  AgentLaunchError,
  AgentLaunchService,
} from "../service/agent-launch-service.ts";
import type {
  AgentSlashCommandsError,
  AgentSlashCommandsService,
} from "../service/agent-slash-commands-service.ts";
import type { BoardService } from "../service/board-service.ts";
import type { OwnerSendService } from "../service/owner-send-service.ts";
import {
  buildOrpcError,
  requireService,
  throwAgentActionError,
  throwRenameAgentError,
} from "./segment3-handlers.ts";

function requireAvailableService<T>(service: T | undefined): T {
  if (service === undefined) {
    throw buildOrpcError("BACKEND_UNAVAILABLE", 503, {}, true, "retry_with_backoff");
  }
  return service;
}

function throwAgentLaunchError(err: AgentLaunchError): never {
  switch (err.code) {
    case "LAUNCH_PROVIDER_UNSUPPORTED":
      throw buildOrpcError("LAUNCH_PROVIDER_UNSUPPORTED", 400, { provider: err.provider }, false, "fix_input");
    case "MACHINE_NOT_FOUND":
      throw buildOrpcError("MACHINE_NOT_FOUND", 404, { machine: err.machine }, false, "verify_machine_target");
    case "MACHINE_UNREACHABLE":
      throw buildOrpcError("MACHINE_UNREACHABLE", 503, { machineCode: err.machineCode }, true, "retry_with_backoff");
    case "MACHINE_REFUSED":
      // 说明文字只写代号和代号样子的短名字（见 `nameClashMessage`），不带真设备名。
      throw new ORPCError("INVALID_INPUT", { status: 400, message: err.message, data: { params: { field: "machine" }, retryable: false, aiHint: "fix_input" } });
    case "AGENT_LAUNCH_FAILED":
      throw buildOrpcError("AGENT_LAUNCH_FAILED", 502, { reason: err.reason }, true, "retry_with_backoff");
  }
}

function throwSlashCommandsError(err: AgentSlashCommandsError): never {
  switch (err.code) {
    case "AGENT_NOT_FOUND":
      throw buildOrpcError("AGENT_NOT_FOUND", 404, { agentId: err.agentId }, false, "verify_agent_id");
    case "MACHINE_UNREACHABLE":
      throw buildOrpcError("MACHINE_UNREACHABLE", 503, { machineCode: err.machineCode }, true, "retry_with_backoff");
    case "SLASH_COMMANDS_UNAVAILABLE":
      throw buildOrpcError("SLASH_COMMANDS_UNAVAILABLE", 502, { reason: err.reason }, true, "retry_with_backoff");
  }
}

function isRetryableAgentFilesReason(reason: AgentFilesUnavailableReason): boolean {
  return reason !== "not_in_git_repo" && reason !== "git_not_found";
}

function throwAgentFilesError(err: AgentFilesError): never {
  switch (err.code) {
    case "AGENT_NOT_FOUND":
      throw buildOrpcError("AGENT_NOT_FOUND", 404, { agentId: err.agentId }, false, "verify_agent_id");
    case "MACHINE_UNREACHABLE":
      throw buildOrpcError("MACHINE_UNREACHABLE", 503, { machineCode: err.machineCode }, true, "retry_with_backoff");
    case "AGENT_FILES_UNAVAILABLE":
      throw buildOrpcError(
        "AGENT_FILES_UNAVAILABLE",
        502,
        { reason: err.reason },
        isRetryableAgentFilesReason(err.reason),
        "retry_with_backoff",
      );
  }
}

export async function dispatchAgentRename(
  boardService: BoardService,
  input: RenameAgentInput,
): Promise<RenameAgentOutput> {
  if (boardService.renameAgent === undefined) {
    throwRenameAgentError({ ok: false, code: "BACKEND_UNAVAILABLE" });
  }
  const res = await boardService.renameAgent(input.agentId, input.name);
  if (!res.ok) throwRenameAgentError(res);
  return res.output;
}

export async function dispatchAgentUploadImage(
  service: AgentActionService | undefined,
  input: UploadAgentImageInput,
): Promise<UploadAgentImageOutput> {
  const res = await requireService(service).uploadImage(input);
  if (!res.ok) throwAgentActionError(res);
  return res.output;
}

export async function dispatchAgentInterrupt(
  service: AgentActionService | undefined,
  input: InterruptAgentInput,
): Promise<InterruptAgentOutput> {
  const res = await requireService(service).interruptAgent(input);
  if (!res.ok) throwAgentActionError(res);
  return res.output;
}

function resolveSendMessageInputWithIdempotencyKey(
  input: SendAgentMessageInput,
  idempotencyKeyHeader: string | undefined,
): SendAgentMessageInput {
  const trimmed = idempotencyKeyHeader?.trim();
  if (trimmed === undefined || trimmed.length === 0) return input;
  const parsed = OutboundMessageIdSchema.safeParse(trimmed);
  if (!parsed.success) {
    throw buildOrpcError("INVALID_INPUT", 400, { field: "idempotencyKey" }, false, "fix_input");
  }
  if (input.messageId !== undefined && input.messageId !== parsed.data) {
    throw buildOrpcError("INVALID_INPUT", 400, { field: "idempotencyKey" }, false, "fix_input");
  }
  return input.messageId !== undefined ? input : { ...input, messageId: parsed.data };
}

export async function dispatchOwnerSendMessage(
  service: OwnerSendService | undefined,
  input: SendAgentMessageInput,
  idempotencyKeyHeader?: string,
): Promise<SendAgentMessageOutput> {
  const effectiveInput = resolveSendMessageInputWithIdempotencyKey(input, idempotencyKeyHeader);
  const res = await requireAvailableService(service).sendMessage(effectiveInput);
  if (!res.ok) throwAgentActionError(res);
  return res.output;
}

export async function dispatchAgentLaunch(
  service: AgentLaunchService | undefined,
  input: LaunchAgentInput,
): Promise<LaunchAgentOutput> {
  const res = await requireAvailableService(service).launchAgent(input);
  if (!res.ok) throwAgentLaunchError(res);
  return res.output;
}

export async function dispatchListSlashCommands(
  service: AgentSlashCommandsService | undefined,
  input: ListAgentSlashCommandsInput,
): Promise<ListAgentSlashCommandsOutput> {
  const res = await requireAvailableService(service).listSlashCommands(input);
  if (!res.ok) throwSlashCommandsError(res);
  return res.output;
}

export async function dispatchListAgentFiles(
  service: AgentFilesService | undefined,
  input: ListAgentFilesInput,
): Promise<ListAgentFilesOutput> {
  const res = await requireAvailableService(service).listFiles(input);
  if (!res.ok) throwAgentFilesError(res);
  return res.output;
}
