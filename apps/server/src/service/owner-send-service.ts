import { randomBytes } from "node:crypto";
import {
  OutboundMessageIdSchema,
  SLASH_COMMAND_NAME_MAX_LENGTH,
  type AgentId,
  type OutboundMessageId,
  type SendAgentMessageInput,
  type SendAgentMessageOutput,
  type SlashCommand,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { inspectLocalProcess, type LocalProcessStatus } from "../adapters/process-tree.ts";
import { PerMachineSerialQueue } from "../adapters/remote-file-slice-reader.ts";
import { createRemoteProcessInspector, type RemoteProcessInspector } from "../adapters/remote-process-check.ts";
import {
  checkSendableRuntime,
  composeMessagePayload,
  mapPutOrSendRpcError,
  verifyLiveAgentProcessBeforeSend,
  type AgentActionError,
} from "./agent-action-guards.ts";
import type { AgentSlashCommandsService } from "./agent-slash-commands-service.ts";
import type { AgentRuntimeTarget, BoardService } from "./board-service.ts";
import type { ConversationService } from "./conversation-service.ts";
import type { StagedImageStore } from "./staged-image-store.ts";

type OwnerSendResult =
  | { readonly ok: true; readonly output: SendAgentMessageOutput }
  | AgentActionError;

interface SlashCommandCandidate {
  readonly command: string;
  readonly trailingSpace: boolean;
  readonly rest: string;
}

const SLASH_COMMAND_CANDIDATE_RE = /^\/([A-Za-z0-9_][A-Za-z0-9_.:-]*)(?:(\s)([\s\S]*))?$/u;

export function parseSlashCommandCandidate(payload: string): SlashCommandCandidate | null {
  const match = SLASH_COMMAND_CANDIDATE_RE.exec(payload);
  if (match === null) return null;
  const command = match[1];
  if (command === undefined || command.length > SLASH_COMMAND_NAME_MAX_LENGTH) return null;
  const sep = match[2];
  const afterSep = match[3] ?? "";
  if (sep === undefined) return { command, trailingSpace: false, rest: "" };
  if (sep === " ") return { command, trailingSpace: true, rest: afterSep };
  return { command, trailingSpace: false, rest: `${sep}${afterSep}` };
}

function isRecognizedSlashCommand(commands: readonly SlashCommand[], command: string): boolean {
  return commands.some((entry) => entry.name === command || entry.aliases.includes(command));
}

export interface OwnerSendServiceOptions {
  readonly boardService: BoardService;
  readonly conversationService: ConversationService;
  readonly stagedImages: StagedImageStore;
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly agentSlashCommandsService?: AgentSlashCommandsService;
  readonly logger: ServerLogger;
  readonly inspectLocalProcess?: (pid: number) => Promise<LocalProcessStatus>;
  readonly inspectRemoteProcess?: RemoteProcessInspector;
  readonly remoteQueue?: PerMachineSerialQueue;
  readonly remoteExecTimeoutSeconds?: number;
  readonly now?: () => Date;
}

export interface OwnerSendService {
  sendMessage(input: SendAgentMessageInput): Promise<OwnerSendResult>;
}

class OwnerSendServiceImpl implements OwnerSendService {
  private readonly options: OwnerSendServiceOptions;
  private readonly now: () => Date;
  private readonly remoteInspector: RemoteProcessInspector;

  constructor(options: OwnerSendServiceOptions) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
    this.remoteInspector =
      options.inspectRemoteProcess ??
      createRemoteProcessInspector({
        herdrClient: options.herdrClient,
        remoteQueue: options.remoteQueue ?? new PerMachineSerialQueue(),
        timeoutSeconds: options.remoteExecTimeoutSeconds ?? 5,
      });
  }

  private async resolveRecognizedSlashCommand(
    runtime: AgentRuntimeTarget,
    payload: string,
  ): Promise<
    | { readonly ok: true; readonly candidate: SlashCommandCandidate | null }
    | { readonly ok: false; readonly reason: "lookup_failed" }
  > {
    const slashService = this.options.agentSlashCommandsService;
    if (
      slashService === undefined ||
      this.options.herdrDispatch.typeSlashCommand === undefined ||
      runtime.summary.provider !== "claude_code"
    ) {
      return { ok: true, candidate: null };
    }
    const candidate = parseSlashCommandCandidate(payload);
    if (candidate === null) return { ok: true, candidate: null };
    try {
      const res = await slashService.listSlashCommands({ agentId: runtime.summary.id });
      if (!res.ok || !res.output.supported) return { ok: true, candidate: null };
      return {
        ok: true,
        candidate: isRecognizedSlashCommand(res.output.commands, candidate.command) ? candidate : null,
      };
    } catch (err: unknown) {
      this.options.logger.warn("agent_slash_command_lookup_failed", {
        agentId: runtime.summary.id,
        command: candidate.command,
        error: err,
      });
      return { ok: false, reason: "lookup_failed" };
    }
  }

  private async dispatchPayload(params: {
    readonly hcAddress: string;
    readonly payload: string;
    readonly slash: SlashCommandCandidate | null;
    readonly ifStatus: "idle" | "working" | undefined;
    readonly agentId: AgentId;
    readonly messageId: OutboundMessageId;
  }): Promise<{ readonly started: boolean | null | undefined }> {
    const ifStatusOpt = params.ifStatus !== undefined ? { ifStatus: params.ifStatus } : {};
    const typeSlash = this.options.herdrDispatch.typeSlashCommand?.bind(this.options.herdrDispatch);
    if (params.slash === null || typeSlash === undefined) {
      const res = await this.options.herdrDispatch.sendToTerminal({
        terminal: params.hcAddress,
        text: params.payload,
        ...ifStatusOpt,
      });
      return { started: res.started };
    }
    if (params.slash.rest.length === 0) {
      await typeSlash({
        terminal: params.hcAddress,
        command: params.slash.command,
        trailingSpace: params.slash.trailingSpace,
        submit: true,
      });
      return { started: undefined };
    }
    await typeSlash({
      terminal: params.hcAddress,
      command: params.slash.command,
      trailingSpace: params.slash.trailingSpace,
      submit: false,
    });
    try {
      const res = await this.options.herdrDispatch.sendToTerminal({
        terminal: params.hcAddress,
        text: params.slash.rest,
        ...ifStatusOpt,
      });
      return { started: res.started };
    } catch (err: unknown) {
      this.options.logger.warn("agent_slash_command_args_send_failed", {
        agentId: params.agentId,
        messageId: params.messageId,
        command: params.slash.command,
        error: err,
      });
      throw err;
    }
  }

  private async resolveAndCheckTarget(input: SendAgentMessageInput, imagePaths: readonly string[]): Promise<
    | { readonly ok: true; readonly fresh: AgentRuntimeTarget; readonly hcAddress: string; readonly watermark: Awaited<ReturnType<ConversationService["capturePreSendWatermark"]>>; readonly payload: string; readonly slash: SlashCommandCandidate | null }
    | AgentActionError
  > {
    const runtime = this.options.boardService.getAgentRuntime(input.agentId);
    if (runtime === null) return { ok: false, code: "AGENT_NOT_FOUND", agentId: input.agentId };
    const payload = composeMessagePayload(input.text, imagePaths);
    const slashRes = await this.resolveRecognizedSlashCommand(runtime, payload);
    const slashCandidate = slashRes.ok ? slashRes.candidate : null;
    const watermark = await this.options.conversationService.capturePreSendWatermark(input.agentId);
    const fresh = this.options.boardService.getAgentRuntime(input.agentId);
    if (fresh === null) return { ok: false, code: "AGENT_NOT_FOUND", agentId: input.agentId };
    const rechecked = checkSendableRuntime(fresh, input.expectedStatus);
    if (rechecked !== null) return rechecked;
    const liveBlocked = await verifyLiveAgentProcessBeforeSend({
      runtime: fresh,
      watermark,
      expectedStatus: input.expectedStatus,
      inspectLocal: this.options.inspectLocalProcess ?? inspectLocalProcess,
      inspectRemote: this.remoteInspector,
    });
    if (liveBlocked !== null) return liveBlocked;
    if (fresh.hcAddress === null) {
      return { ok: false, code: "MACHINE_UNREACHABLE", machineCode: fresh.summary.machineCode };
    }
    return {
      ok: true, fresh, hcAddress: fresh.hcAddress, watermark, payload,
      slash: fresh.summary.provider === "claude_code" ? slashCandidate : null,
    };
  }

  async sendMessage(input: SendAgentMessageInput): Promise<OwnerSendResult> {
    const runtime = this.options.boardService.getAgentRuntime(input.agentId);
    if (runtime === null) return { ok: false, code: "AGENT_NOT_FOUND", agentId: input.agentId };
    const blocked = checkSendableRuntime(runtime, input.expectedStatus);
    if (blocked !== null) return blocked;
    const imageIds = input.imageIds ?? [];
    const resolvedImages = this.options.stagedImages.resolveForSend(input.agentId, imageIds);
    if (!resolvedImages.ok) {
      return { ok: false, code: "IMAGE_ATTACHMENT_NOT_FOUND", imageId: resolvedImages.missingImageId };
    }
    const imagePaths = resolvedImages.records.map((r) => r.remotePath);
    const target = await this.resolveAndCheckTarget(input, imagePaths);
    if (!target.ok) return target;
    const herdrState = target.fresh.terminal?.status?.state;
    const ifStatus = herdrState === "working" ? "working" : herdrState === "idle" ? "idle" : undefined;
    const messageId = OutboundMessageIdSchema.parse(`msg:${randomBytes(12).toString("hex")}`);
    this.options.conversationService.registerPendingOutboundMessage({
      agentId: input.agentId, messageId, text: input.text, stagedImagePaths: imagePaths,
      preSendSessionId: target.watermark.sessionId, preSendByteOffset: target.watermark.byteOffset,
    });
    let sendOutcome: { readonly started: boolean | null | undefined };
    try {
      sendOutcome = await this.dispatchPayload({
        hcAddress: target.hcAddress, payload: target.payload, slash: target.slash, ifStatus, agentId: input.agentId, messageId,
      });
    } catch (err: unknown) {
      this.options.conversationService.untrackOutboundMessage(input.agentId, messageId);
      return mapPutOrSendRpcError(err, target.fresh, this.options.boardService.getAgentRuntime(input.agentId), input.expectedStatus);
    }
    this.options.stagedImages.markUsed(imageIds);
    const isWorking = target.fresh.summary.status === "working" || ifStatus === "working";
    const deliveryState = isWorking || sendOutcome.started === false ? "queued" : "delivered";
    this.options.conversationService.nudgeAfterSend(input.agentId, target.watermark.sessionId);
    this.options.logger.operation("agent_message_sent", { agentId: input.agentId, messageId, deliveryState, imageCount: imageIds.length });
    return {
      ok: true,
      output: { messageId, agentId: input.agentId, deliveryState, sentAt: this.now().toISOString(), imageCount: imageIds.length },
    };
  }
}

export function createOwnerSendService(options: OwnerSendServiceOptions): OwnerSendService {
  return new OwnerSendServiceImpl(options);
}
