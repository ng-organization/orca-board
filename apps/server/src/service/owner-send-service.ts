import { randomBytes } from "node:crypto";
import { OutboundMessageIdSchema, SLASH_COMMAND_NAME_MAX_LENGTH, type AgentId, type OutboundMessageId, type SendAgentMessageInput, type SendableAgentStatus, type SlashCommand } from "@orca-board/contract";
import { extractHerdrRpcErrorKind } from "../adapters/herdr-actions.ts";
import { SLASH_COMMAND_TOKEN_PATTERN, type HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrSendParams, HerdrSendResult, HerdrStatus } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { inspectLocalProcess, type LocalProcessStatus } from "../adapters/process-tree.ts";
import { PerMachineSerialQueue } from "../adapters/remote-file-slice-reader.ts";
import { createRemoteProcessInspector, type RemoteProcessInspector } from "../adapters/remote-process-check.ts";
import { checkSendableRuntime, composeMessagePayload, mapPutOrSendRpcError, verifyLiveAgentProcessBeforeSend, type AgentActionError } from "./agent-action-guards.ts";
import { computeAgentInstanceRoot } from "./agent-instance-key.ts";
import type { AgentSlashCommandsService } from "./agent-slash-commands-service.ts";
import type { AgentRuntimeTarget, BoardService } from "./board-service.ts";
import type { ConversationService, PreSendWatermark } from "./conversation-service.ts";
import { OwnerSendDedupeStore, type OwnerSendResult } from "./owner-send-dedupe.ts";
import type { StagedImageStore } from "./staged-image-store.ts";

interface SlashCommandCandidate {
  readonly command: string;
  readonly trailingSpace: boolean;
  readonly rest: string;
}

/**
 * Exhaustive classification of all 5 `herdr-core` `terminal.status.state` values (`HerdrStatus["state"]`):
 * - `idle`: stopped at the input prompt waiting for input with no finished turn yet (e.g. right after startup; board `idle`).
 * - `done`: finished a turn and stopped at the input prompt waiting for input (reported by Claude Code after answering;
 *   board shows `new_reply` until read, then `idle`).
 * - `working`: actively executing a turn; slash commands are not typed key-by-key into running work (pasted/queued instead).
 * - `blocked`: stopped on an interactive approval/question/login dialog (board `waiting`); not sendable.
 * - `error`: terminal reported an error (board `error`); not sendable.
 *
 * Both `idle` and `done` mean the terminal is waiting for input (eligible for key-by-key slash-command typing and
 * residual prefix backspace cleanup). Because `herdr-core` `terminal.send` `if` only accepts `"idle" | "working"`
 * with strict equality (`hc send --if`), `done` must omit `ifStatus` (`undefined`) rather than passing `"idle"`.
 */
const HERDR_STATE_WAITING_FOR_INPUT: Readonly<Record<HerdrStatus["state"], boolean>> = {
  idle: true, done: true, working: false, blocked: false, error: false,
};

export function isHerdrStateWaitingForInput(
  state: HerdrStatus["state"] | null | undefined,
): state is "idle" | "done" {
  return state !== null && state !== undefined && HERDR_STATE_WAITING_FOR_INPUT[state];
}

function resolveHerdrSendIfStatus(
  state: HerdrStatus["state"] | null | undefined,
): "idle" | "working" | undefined {
  return state === "working" ? "working" : state === "idle" ? "idle" : undefined;
}

const SLASH_COMMAND_CANDIDATE_RE = new RegExp(
  `^/(${SLASH_COMMAND_TOKEN_PATTERN})(?:([ \\t\\r\\n])([\\s\\S]*))?$`,
  "u",
);
const ASCII_WHITESPACE_ONLY_RE = /^[ \t\r\n]+$/u;
const UNSAFE_CLEANUP_RPC_KINDS = new Set(["status_mismatch", "blocked", "finished", "not_found"]);

export function parseSlashCommandCandidate(payload: string): SlashCommandCandidate | null {
  const match = SLASH_COMMAND_CANDIDATE_RE.exec(payload);
  if (match === null) return null;
  const command = match[1];
  if (command === undefined || command.length > SLASH_COMMAND_NAME_MAX_LENGTH) return null;
  const sep = match[2];
  if (sep === undefined) return { command, trailingSpace: false, rest: "" };
  const rawRest = `${sep}${match[3] ?? ""}`;
  if (ASCII_WHITESPACE_ONLY_RE.test(rawRest)) return { command, trailingSpace: false, rest: "" };
  if (sep === " ") return { command, trailingSpace: true, rest: match[3] ?? "" };
  return { command, trailingSpace: false, rest: rawRest };
}

function isRecognizedSlashCommand(commands: readonly SlashCommand[], command: string): boolean {
  return commands.some((entry) => entry.name === command || entry.aliases.includes(command));
}

function isSafeToClearTypedPrefix(
  err: unknown,
  after: AgentRuntimeTarget | null,
  hcAddress: string,
  expectedStatus: SendableAgentStatus,
): boolean {
  const kind = extractHerdrRpcErrorKind(err);
  if (kind !== null && UNSAFE_CLEANUP_RPC_KINDS.has(kind)) return false;
  if (after === null || after.hcAddress !== hcAddress) return false;
  return isHerdrStateWaitingForInput(after.terminal?.status?.state) && checkSendableRuntime(after, expectedStatus) === null;
}

function checkExpectedInstanceKey(
  runtime: AgentRuntimeTarget,
  expectedInstanceKey: string | undefined,
): AgentActionError | null {
  if (expectedInstanceKey === undefined) return null;
  const currentKey = runtime.summary.instanceKey;
  if (currentKey !== undefined) {
    return currentKey !== expectedInstanceKey
      ? { ok: false, code: "AGENT_NOT_FOUND", agentId: runtime.summary.id }
      : null;
  }
  if (runtime.terminal !== null && !expectedInstanceKey.startsWith(computeAgentInstanceRoot(runtime.terminal))) {
    return { ok: false, code: "AGENT_NOT_FOUND", agentId: runtime.summary.id };
  }
  return null;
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
  private readonly dedupeStore: OwnerSendDedupeStore;

  constructor(options: OwnerSendServiceOptions) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
    this.remoteInspector = options.inspectRemoteProcess ?? createRemoteProcessInspector({
      herdrClient: options.herdrClient,
      remoteQueue: options.remoteQueue ?? new PerMachineSerialQueue(),
      timeoutSeconds: options.remoteExecTimeoutSeconds ?? 5,
    });
    this.dedupeStore = new OwnerSendDedupeStore({ now: this.now });
    options.boardService.onAgentLifecycleChange((ev) => {
      if (ev.kind === "removed") this.dedupeStore.deleteForAgent(ev.agentId);
    });
  }

  private async resolveRecognizedSlashCommand(
    runtime: AgentRuntimeTarget,
    payload: string,
  ): Promise<SlashCommandCandidate | null> {
    const slashService = this.options.agentSlashCommandsService;
    if (
      slashService === undefined ||
      this.options.herdrDispatch.typeSlashCommand === undefined ||
      runtime.summary.provider !== "claude_code" ||
      !isHerdrStateWaitingForInput(runtime.terminal?.status?.state)
    ) {
      return null;
    }
    const candidate = parseSlashCommandCandidate(payload);
    if (candidate === null) return null;
    const res = await slashService
      .listSlashCommands({ agentId: runtime.summary.id })
      .catch((err: unknown) => ({ ok: false as const, code: "SLASH_COMMANDS_UNAVAILABLE" as const, reason: err instanceof Error ? err.message : String(err) }));
    if (!res.ok) {
      this.options.logger.warn("agent_slash_command_lookup_failed", {
        agentId: runtime.summary.id, command: candidate.command, code: res.code,
        ...("reason" in res ? { reason: res.reason } : {}),
      });
      return null;
    }
    return res.output.supported && isRecognizedSlashCommand(res.output.commands, candidate.command) ? candidate : null;
  }

  private async handleSlashArgsFailure(params: {
    readonly err: unknown;
    readonly agentId: AgentId;
    readonly messageId: OutboundMessageId;
    readonly hcAddress: string;
    readonly slash: SlashCommandCandidate;
    readonly expectedStatus: SendableAgentStatus;
  }): Promise<void> {
    const typedCount = 1 + params.slash.command.length + (params.slash.trailingSpace ? 1 : 0);
    const clearTyped = this.options.herdrDispatch.clearTypedSlashCommand?.bind(this.options.herdrDispatch);
    const after = this.options.boardService.getAgentRuntime(params.agentId);
    const canClear = clearTyped !== undefined && isSafeToClearTypedPrefix(params.err, after, params.hcAddress, params.expectedStatus);
    if (!canClear) {
      this.options.logger.warn("agent_slash_command_args_send_failed", {
        agentId: params.agentId, messageId: params.messageId, command: params.slash.command,
        typedCount, residueCleared: false, cleanupReason: clearTyped === undefined ? "cleanup_unavailable" : "state_not_idle_or_unsafe", error: params.err,
      });
      return;
    }
    try {
      await clearTyped({ terminal: params.hcAddress, count: typedCount });
      this.options.logger.warn("agent_slash_command_args_send_failed", {
        agentId: params.agentId, messageId: params.messageId, command: params.slash.command,
        typedCount, residueCleared: true, error: params.err,
      });
    } catch (cleanupError: unknown) {
      this.options.logger.warn("agent_slash_command_args_send_failed", {
        agentId: params.agentId, messageId: params.messageId, command: params.slash.command,
        typedCount, residueCleared: false, cleanupReason: "backspace_failed", error: params.err, cleanupError,
      });
    }
  }

  /** The only exit for text the owner typed: sent unchanged, so the owner-quote check still catches it. */
  private sendOwnerText(params: Omit<HerdrSendParams, "source">): Promise<HerdrSendResult> {
    return this.options.herdrDispatch.sendToTerminal({ ...params, source: "owner" });
  }

  private async dispatchPayload(params: {
    readonly hcAddress: string;
    readonly payload: string;
    readonly slash: SlashCommandCandidate | null;
    readonly waitingForInput: boolean;
    readonly ifStatus: "idle" | "working" | undefined;
    readonly agentId: AgentId;
    readonly messageId: OutboundMessageId;
    readonly expectedStatus: SendableAgentStatus;
  }): Promise<{ readonly started: boolean | null | undefined }> {
    const ifStatusOpt = params.ifStatus !== undefined ? { ifStatus: params.ifStatus } : {};
    const typeSlash = this.options.herdrDispatch.typeSlashCommand?.bind(this.options.herdrDispatch);
    if (params.slash === null || typeSlash === undefined || !params.waitingForInput) {
      const res = await this.sendOwnerText({
        terminal: params.hcAddress, text: params.payload, ...ifStatusOpt,
      });
      return { started: res.started };
    }
    if (params.slash.rest.length === 0) {
      await typeSlash({ terminal: params.hcAddress, command: params.slash.command, trailingSpace: false, submit: true });
      return { started: undefined };
    }
    await typeSlash({ terminal: params.hcAddress, command: params.slash.command, trailingSpace: params.slash.trailingSpace, submit: false });
    try {
      const res = await this.sendOwnerText({
        terminal: params.hcAddress, text: params.slash.rest, ...ifStatusOpt,
      });
      return { started: res.started };
    } catch (err: unknown) {
      await this.handleSlashArgsFailure({
        err, agentId: params.agentId, messageId: params.messageId, hcAddress: params.hcAddress,
        slash: params.slash, expectedStatus: params.expectedStatus,
      });
      throw err;
    }
  }

  private async resolveAndCheckTarget(
    input: SendAgentMessageInput,
    runtime: AgentRuntimeTarget,
    imagePaths: readonly string[],
  ): Promise<
    | { readonly ok: true; readonly fresh: AgentRuntimeTarget; readonly hcAddress: string; readonly watermark: PreSendWatermark; readonly payload: string; readonly slash: SlashCommandCandidate | null }
    | AgentActionError
  > {
    const payload = composeMessagePayload(input.text, imagePaths);
    const slashCandidate = await this.resolveRecognizedSlashCommand(runtime, payload);
    const watermark = await this.options.conversationService.capturePreSendWatermark(input.agentId);
    const fresh = this.options.boardService.getAgentRuntime(input.agentId);
    if (fresh === null) return { ok: false, code: "AGENT_NOT_FOUND", agentId: input.agentId };
    const freshInstanceBlocked = checkExpectedInstanceKey(fresh, input.expectedInstanceKey);
    if (freshInstanceBlocked !== null) return freshInstanceBlocked;
    const rechecked = checkSendableRuntime(fresh, input.expectedStatus);
    if (rechecked !== null) return rechecked;
    const liveBlocked = await verifyLiveAgentProcessBeforeSend({
      runtime: fresh, watermark, expectedStatus: input.expectedStatus,
      inspectLocal: this.options.inspectLocalProcess ?? inspectLocalProcess,
      inspectRemote: this.remoteInspector,
    });
    if (liveBlocked !== null) return liveBlocked;
    const latest = this.options.boardService.getAgentRuntime(input.agentId);
    if (latest === null) return { ok: false, code: "AGENT_NOT_FOUND", agentId: input.agentId };
    const latestInstanceBlocked = checkExpectedInstanceKey(latest, input.expectedInstanceKey);
    if (latestInstanceBlocked !== null) return latestInstanceBlocked;
    const latestBlocked = checkSendableRuntime(latest, input.expectedStatus);
    if (latestBlocked !== null) return latestBlocked;
    if (latest.hcAddress === null) {
      return { ok: false, code: "MACHINE_UNREACHABLE", machineCode: latest.summary.machineCode };
    }
    if (latest.hcAddress !== runtime.hcAddress || latest.hcAddress !== fresh.hcAddress) {
      return { ok: false, code: "TERMINAL_NOT_READY", agentId: input.agentId, retryAfterMs: 1_000 };
    }
    const stillWaitingForInput =
      latest.summary.provider === runtime.summary.provider &&
      isHerdrStateWaitingForInput(latest.terminal?.status?.state);
    return {
      ok: true, fresh: latest, hcAddress: latest.hcAddress, watermark, payload,
      slash: stillWaitingForInput ? slashCandidate : null,
    };
  }

  sendMessage(input: SendAgentMessageInput): Promise<OwnerSendResult> {
    if (input.messageId !== undefined) {
      const explicitId = input.messageId;
      return this.dedupeStore.run(input.agentId, explicitId, () => this.executeSend(input, explicitId));
    }
    const generatedId = OutboundMessageIdSchema.parse(`msg:${randomBytes(12).toString("hex")}`);
    return this.executeSend(input, generatedId);
  }

  private async executeSend(input: SendAgentMessageInput, messageId: OutboundMessageId): Promise<OwnerSendResult> {
    const runtime = this.options.boardService.getAgentRuntime(input.agentId);
    if (runtime === null) return { ok: false, code: "AGENT_NOT_FOUND", agentId: input.agentId };
    const instanceBlocked = checkExpectedInstanceKey(runtime, input.expectedInstanceKey);
    if (instanceBlocked !== null) return instanceBlocked;
    const blocked = checkSendableRuntime(runtime, input.expectedStatus);
    if (blocked !== null) return blocked;
    const imageIds = input.imageIds ?? [];
    const resolvedImages = this.options.stagedImages.resolveForSend(input.agentId, imageIds);
    if (!resolvedImages.ok) return { ok: false, code: "IMAGE_ATTACHMENT_NOT_FOUND", imageId: resolvedImages.missingImageId };
    const imagePaths = resolvedImages.records.map((r) => r.remotePath);
    const target = await this.resolveAndCheckTarget(input, runtime, imagePaths);
    if (!target.ok) return target;
    const herdrState = target.fresh.terminal?.status?.state;
    const waitingForInput = isHerdrStateWaitingForInput(herdrState);
    const ifStatus = resolveHerdrSendIfStatus(herdrState);
    const trackDelivery = target.watermark.locateUnavailable !== true;
    if (trackDelivery) {
      this.options.conversationService.registerPendingOutboundMessage({
        agentId: input.agentId, messageId, text: input.text, stagedImagePaths: imagePaths,
        preSendSessionId: target.watermark.sessionId, preSendByteOffset: target.watermark.byteOffset,
      });
    }
    let sendOutcome: { readonly started: boolean | null | undefined };
    try {
      sendOutcome = await this.dispatchPayload({
        hcAddress: target.hcAddress, payload: target.payload, slash: target.slash, waitingForInput, ifStatus,
        agentId: input.agentId, messageId, expectedStatus: input.expectedStatus,
      });
    } catch (err: unknown) {
      if (trackDelivery) this.options.conversationService.untrackOutboundMessage(input.agentId, messageId);
      return mapPutOrSendRpcError(err, target.fresh, this.options.boardService.getAgentRuntime(input.agentId), input.expectedStatus);
    }
    this.options.stagedImages.markUsed(imageIds);
    const isWorking =
      herdrState !== undefined
        ? herdrState === "working"
        : target.fresh.summary.status === "working";
    const deliveryState = isWorking || sendOutcome.started === false ? "queued" : "delivered";
    const deliveryTracking = trackDelivery ? ("tracked" as const) : ("unverified" as const);
    if (trackDelivery) this.options.conversationService.nudgeAfterSend(input.agentId, target.watermark.sessionId);
    this.options.logger.operation("agent_message_sent", {
      agentId: input.agentId, messageId, deliveryState, deliveryTracking, imageCount: imageIds.length,
    });
    return {
      ok: true,
      output: {
        messageId, agentId: input.agentId, deliveryState, deliveryTracking,
        ...(deliveryTracking === "unverified" ? { deliveryTrackingReason: "session_locate_unavailable" as const } : {}),
        sentAt: this.now().toISOString(), imageCount: imageIds.length,
      },
    };
  }
}

export function createOwnerSendService(options: OwnerSendServiceOptions): OwnerSendService {
  return new OwnerSendServiceImpl(options);
}
