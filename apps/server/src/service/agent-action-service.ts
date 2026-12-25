import { randomBytes } from "node:crypto";
import {
  LOCAL_MACHINE_CODE,
  MAX_IMAGE_UPLOAD_BYTES,
  type InterruptAgentInput,
  type InterruptAgentOutput,
  type UploadAgentImageInput,
  type UploadAgentImageOutput,
} from "@orca-board/contract";
import { extractHerdrRpcErrorKind } from "../adapters/herdr-actions.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import {
  checkSendableRuntime,
  mapInterruptOutcome,
  mapPutOrSendRpcError,
  parseAllowedImageMime,
  type AgentActionError,
} from "./agent-action-guards.ts";
import type { BoardService } from "./board-service.ts";
import { StagedImageStore, extensionForImageMime } from "./staged-image-store.ts";

export type { AgentActionError };

type UploadImageResult =
  | { readonly ok: true; readonly output: UploadAgentImageOutput }
  | AgentActionError;

type InterruptAgentResult =
  | { readonly ok: true; readonly output: InterruptAgentOutput }
  | AgentActionError;

export interface AgentActionServiceOptions {
  readonly boardService: BoardService;
  readonly herdrClient: HerdrClientPort;
  readonly logger: ServerLogger;
  readonly stagedImages?: StagedImageStore;
  readonly unusedImageTtlMs?: number;
  readonly usedImageTtlMs?: number;
  readonly cleanupIntervalMs?: number;
  readonly removeLocalFile?: (filePath: string) => Promise<void>;
  readonly now?: () => Date;
}

export interface AgentActionService {
  uploadImage(input: UploadAgentImageInput): Promise<UploadImageResult>;
  interruptAgent(input: InterruptAgentInput): Promise<InterruptAgentResult>;
  cleanupExpiredImagesOnce(): Promise<number>;
  close(): void;
}

class AgentActionServiceImpl implements AgentActionService {
  private readonly options: AgentActionServiceOptions;
  private readonly now: () => Date;
  private readonly images: StagedImageStore;
  private readonly unsubscribeLifecycle: () => void;

  constructor(options: AgentActionServiceOptions) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
    this.images =
      options.stagedImages ??
      new StagedImageStore({
        herdrClient: options.herdrClient,
        logger: options.logger,
        ...(options.unusedImageTtlMs !== undefined ? { unusedTtlMs: options.unusedImageTtlMs } : {}),
        ...(options.usedImageTtlMs !== undefined ? { usedTtlMs: options.usedImageTtlMs } : {}),
        ...(options.cleanupIntervalMs !== undefined ? { cleanupIntervalMs: options.cleanupIntervalMs } : {}),
        ...(options.removeLocalFile !== undefined ? { removeLocalFile: options.removeLocalFile } : {}),
        now: this.now,
      });
    this.unsubscribeLifecycle = options.boardService.onAgentLifecycleChange((ev) => {
      if (ev.kind === "removed") {
        void this.images.cleanupForAgent(ev.agentId).catch((err: unknown) => {
          this.options.logger.debug("agent_removed_image_cleanup_failed", { agentId: ev.agentId, error: err });
        });
      }
    });
  }

  async uploadImage(input: UploadAgentImageInput): Promise<UploadImageResult> {
    const runtime = this.options.boardService.getAgentRuntime(input.agentId);
    if (runtime === null) return { ok: false, code: "AGENT_NOT_FOUND", agentId: input.agentId };
    const blocked = checkSendableRuntime(runtime, input.expectedStatus);
    if (blocked !== null) return blocked;
    if (input.file.size > MAX_IMAGE_UPLOAD_BYTES) {
      return { ok: false, code: "IMAGE_TOO_LARGE", maxBytes: MAX_IMAGE_UPLOAD_BYTES };
    }
    const mimeType = parseAllowedImageMime(input.file.type);
    if (mimeType === null) {
      return {
        ok: false,
        code: "UNSUPPORTED_IMAGE_TYPE",
        ...(input.file.type.length > 0 ? { mimeType: input.file.type.slice(0, 120) } : {}),
      };
    }
    if (runtime.hcAddress === null || this.options.herdrClient.putTerminalFile === undefined) {
      return { ok: false, code: "MACHINE_UNREACHABLE", machineCode: runtime.summary.machineCode };
    }
    const bytes = Buffer.from(await input.file.arrayBuffer());
    if (bytes.length > MAX_IMAGE_UPLOAD_BYTES) {
      return { ok: false, code: "IMAGE_TOO_LARGE", maxBytes: MAX_IMAGE_UPLOAD_BYTES };
    }
    const fileName = `orca-${randomBytes(8).toString("hex")}.${extensionForImageMime(mimeType)}`;
    let putRes;
    try {
      putRes = await this.options.herdrClient.putTerminalFile({
        terminal: runtime.hcAddress,
        name: fileName,
        dataBase64: bytes.toString("base64"),
      });
    } catch (err: unknown) {
      return mapPutOrSendRpcError(
        err,
        runtime,
        this.options.boardService.getAgentRuntime(input.agentId),
        input.expectedStatus,
      );
    }
    const staged = this.images.register({
      agentId: input.agentId,
      machineCode: runtime.summary.machineCode,
      hcMachineName: runtime.machineInfo.hcMachineName,
      remotePath: putRes.path,
      mimeType,
      sizeBytes: bytes.length,
    });
    return {
      ok: true,
      output: {
        imageId: staged.imageId,
        agentId: input.agentId,
        mimeType: staged.mimeType,
        sizeBytes: staged.sizeBytes,
        expiresAt: new Date(staged.expiresAtMs).toISOString(),
      },
    };
  }

  async interruptAgent(input: InterruptAgentInput): Promise<InterruptAgentResult> {
    const runtime = this.options.boardService.getAgentRuntime(input.agentId);
    if (runtime === null) return { ok: false, code: "AGENT_NOT_FOUND", agentId: input.agentId };
    if (runtime.terminal === null || runtime.terminal.state === "finished") {
      return { ok: false, code: "AGENT_NOT_RUNNING", agentId: input.agentId, currentStatus: runtime.summary.status };
    }
    if (runtime.summary.machineCode !== LOCAL_MACHINE_CODE && !runtime.machineInfo.machineConnected) {
      return { ok: false, code: "MACHINE_UNREACHABLE", machineCode: runtime.summary.machineCode };
    }
    const terminalState = runtime.terminal.status?.state;
    const isAlreadyIdle =
      terminalState !== undefined
        ? terminalState === "idle" || terminalState === "done"
        : runtime.summary.status === "idle" || runtime.summary.status === "new_reply";
    if (isAlreadyIdle) {
      return {
        ok: true,
        output: { agentId: input.agentId, outcome: "already_idle", status: runtime.summary.status, interruptedAt: this.now().toISOString() },
      };
    }
    if (runtime.hcAddress === null || this.options.herdrClient.interruptTerminal === undefined) {
      return { ok: false, code: "MACHINE_UNREACHABLE", machineCode: runtime.summary.machineCode };
    }
    let res;
    try {
      res = await this.options.herdrClient.interruptTerminal({ terminal: runtime.hcAddress });
    } catch (err: unknown) {
      const kind = extractHerdrRpcErrorKind(err);
      if (kind === "finished") return { ok: false, code: "AGENT_NOT_RUNNING", agentId: input.agentId, currentStatus: runtime.summary.status };
      if (kind === "not_found") return { ok: false, code: "AGENT_NOT_FOUND", agentId: input.agentId };
      return { ok: false, code: "MACHINE_UNREACHABLE", machineCode: runtime.summary.machineCode };
    }
    const latestStatus = this.options.boardService.getAgentRuntime(input.agentId)?.summary.status ?? runtime.summary.status;
    const outcome = mapInterruptOutcome(res.outcome);
    this.options.logger.operation("agent_interrupted", { agentId: input.agentId, outcome });
    return { ok: true, output: { agentId: input.agentId, outcome, status: latestStatus, interruptedAt: this.now().toISOString() } };
  }

  cleanupExpiredImagesOnce(): Promise<number> {
    return this.images.cleanupExpiredOnce();
  }

  close(): void {
    this.unsubscribeLifecycle();
    this.images.close();
  }
}

export function createAgentActionService(options: AgentActionServiceOptions): AgentActionService {
  return new AgentActionServiceImpl(options);
}
