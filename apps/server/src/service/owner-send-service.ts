import { randomBytes } from "node:crypto";
import {
  OutboundMessageIdSchema,
  type SendAgentMessageInput,
  type SendAgentMessageOutput,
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
import type { BoardService } from "./board-service.ts";
import type { ConversationService } from "./conversation-service.ts";
import type { StagedImageStore } from "./staged-image-store.ts";

type OwnerSendResult =
  | { readonly ok: true; readonly output: SendAgentMessageOutput }
  | AgentActionError;

export interface OwnerSendServiceOptions {
  readonly boardService: BoardService;
  readonly conversationService: ConversationService;
  readonly stagedImages: StagedImageStore;
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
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
    const herdrState = fresh.terminal?.status?.state;
    const ifStatus = herdrState === "working" ? "working" : herdrState === "idle" ? "idle" : undefined;
    const imagePaths = resolvedImages.records.map((r) => r.remotePath);
    const messageId = OutboundMessageIdSchema.parse(`msg:${randomBytes(12).toString("hex")}`);
    this.options.conversationService.registerPendingOutboundMessage({
      agentId: input.agentId, messageId, text: input.text, stagedImagePaths: imagePaths,
      preSendSessionId: watermark.sessionId, preSendByteOffset: watermark.byteOffset,
    });
    let sendRes;
    try {
      sendRes = await this.options.herdrDispatch.sendToTerminal({
        terminal: fresh.hcAddress,
        text: composeMessagePayload(input.text, imagePaths),
        ...(ifStatus !== undefined ? { ifStatus } : {}),
      });
    } catch (err: unknown) {
      this.options.conversationService.untrackOutboundMessage(input.agentId, messageId);
      return mapPutOrSendRpcError(err, fresh, this.options.boardService.getAgentRuntime(input.agentId), input.expectedStatus);
    }
    this.options.stagedImages.markUsed(imageIds);
    const isWorking = fresh.summary.status === "working" || ifStatus === "working";
    const deliveryState =
      isWorking || sendRes.started === false ? "queued" : "delivered";
    this.options.conversationService.nudgeAfterSend(input.agentId, watermark.sessionId);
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
