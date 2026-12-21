import {
  CONVERSATION_OUTPUT_MAX_BYTES, LOCAL_MACHINE_CODE, canIdentityReadAgentConversation,
  type AgentId, type AgentProvider, type ConversationSessionId, type GetConversationInput,
  type GetConversationOutputInput, type Identity, type OutboundMessageId,
} from "@orca-board/contract";
import { createAgyConversationReader } from "../adapters/agy-reader.ts";
import { createClaudeConversationReader } from "../adapters/claude-reader.ts";
import type { LocatedSession, OutputSourceRef, ProviderConversationReader, SessionLocateResult, SessionLocatorPort } from "../adapters/conversation-types.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { createLocalFileSliceReader, type FileSliceReaderPort } from "../adapters/local-file-slice-reader.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { PerMachineSerialQueue, RemoteMachineExecError, createRemoteFileSliceReader } from "../adapters/remote-file-slice-reader.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { AgentRuntimeTarget, BoardService } from "./board-service.ts";
import { ConversationOutputStore, sliceUtf8TextByBytes } from "./conversation-output-store.ts";
import {
  buildEmptyConversationOutput, buildFallbackConversationOutput, loadSessionConversationPage, toStoredSessionsSummary,
  type ConversationErrorResult, type GetConversationResult, type GetOutputResult, type ListSessionsResult, type SubscribeConversationResult,
} from "./conversation-paging.ts";
import { logUnrecognizedRecordOnce } from "./conversation-queue-state.ts";
import { buildConversationTelemetry, createRawConversationTelemetry } from "./conversation-telemetry.ts";
import { ActiveConversationTail } from "./conversation-tail.ts";
import { emptyConversationStream } from "./conversation-tail-stream.ts";
import { createCursorSigner, type CursorSigner } from "./cursor-signer.ts";
import { DeliveryMatcher } from "./delivery-matcher.ts";

export type { ConversationErrorResult };
export interface ConversationServiceOptions {
  readonly boardService: BoardService; readonly herdrClient: HerdrClientPort; readonly store: StoragePort;
  readonly sessionLocator: SessionLocatorPort; readonly logger: ServerLogger; readonly remoteQueue: PerMachineSerialQueue;
  readonly remoteExecTimeoutSeconds: number; readonly localFileReader?: FileSliceReaderPort; readonly cursorSigner?: CursorSigner;
  readonly homeDir?: string; readonly now?: () => Date;
}

export interface PreSendWatermark {
  readonly sessionId: ConversationSessionId | null; readonly byteOffset: number | null; readonly liveSessionVanished: boolean; readonly remoteForegroundDead: boolean;
}

interface OutboundMessageTrackParams {
  readonly agentId: AgentId; readonly messageId: OutboundMessageId; readonly text: string;
  readonly stagedImagePaths: readonly string[]; readonly preSendSessionId: ConversationSessionId | null; readonly preSendByteOffset: number | null;
}

export interface ConversationService {
  getConversation(identity: Identity, input: GetConversationInput): Promise<GetConversationResult>;
  listSessions(identity: Identity, agentId: AgentId): Promise<ListSessionsResult>;
  getOutput(identity: Identity, input: GetConversationOutputInput): Promise<GetOutputResult>;
  getCurrentSessionId?(agentId: AgentId): ConversationSessionId | null;
  subscribeConversation(agentId: AgentId, afterSeq: number | undefined, signal?: AbortSignal): SubscribeConversationResult;
  capturePreSendWatermark(agentId: AgentId): Promise<PreSendWatermark>;
  registerPendingOutboundMessage(params: OutboundMessageTrackParams): void;
  untrackOutboundMessage(agentId: AgentId, messageId: OutboundMessageId): void;
  nudgeAfterSend(agentId: AgentId, preSendSessionId: ConversationSessionId | null): void;
  trackOutboundMessage(params: OutboundMessageTrackParams): void;
  close(): void;
}

class ConversationServiceImpl implements ConversationService {
  private readonly options: ConversationServiceOptions;
  private readonly now: () => Date;
  private readonly localFileReader: FileSliceReaderPort;
  private readonly cursorSigner: CursorSigner;
  private readonly outputStore = new ConversationOutputStore();
  private readonly deliveryMatcher: DeliveryMatcher;
  private readonly readers: ReadonlyMap<AgentProvider, ProviderConversationReader>;
  private readonly activeTails = new Map<AgentId, ActiveConversationTail>();
  private readonly warnedUnrecognizedByAgent = new Map<AgentId, Set<string>>();
  private readonly unsubscribeLifecycle: () => void;

  constructor(options: ConversationServiceOptions) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
    this.localFileReader = options.localFileReader ?? createLocalFileSliceReader();
    this.cursorSigner = options.cursorSigner ?? createCursorSigner();
    this.deliveryMatcher = new DeliveryMatcher(options.homeDir, (expired) => {
      const provider = options.boardService.getAgentRuntime(expired.agentId)?.summary.provider ?? null;
      options.logger.warn("conversation_outbound_unmatched", {
        agentId: expired.agentId, messageId: expired.messageId,
        ...(provider !== null ? { provider } : {}), ageMs: expired.ageMs,
        observedUnrecognizedTypes: expired.observedUnrecognizedTypes,
      });
    });
    this.readers = new Map<AgentProvider, ProviderConversationReader>([
      ["claude_code", createClaudeConversationReader()], ["agy", createAgyConversationReader()],
    ]);
    this.unsubscribeLifecycle = options.boardService.onAgentLifecycleChange((ev) => {
      if (ev.kind === "removed") { this.disposeAgentState(ev.agentId); return; }
      if (ev.kind === "updated") this.activeTails.get(ev.agentId)?.nudge(true);
    });
  }

  private disposeAgentState(agentId: AgentId): void {
    const tail = this.activeTails.get(agentId);
    if (tail !== undefined) { tail.dispose(); this.activeTails.delete(agentId); }
    this.outputStore.deleteForAgent(agentId);
    this.deliveryMatcher.deleteForAgent(agentId);
    this.warnedUnrecognizedByAgent.delete(agentId);
  }

  private getAgentWarnSet(agentId: AgentId): Set<string> {
    let seen = this.warnedUnrecognizedByAgent.get(agentId);
    if (seen === undefined) { seen = new Set<string>(); this.warnedUnrecognizedByAgent.set(agentId, seen); }
    return seen;
  }

  private getFileReader(runtime: AgentRuntimeTarget): FileSliceReaderPort | null {
    if (runtime.summary.machineCode === LOCAL_MACHINE_CODE) return this.localFileReader;
    if (!runtime.machineInfo.machineConnected || runtime.machineInfo.hcMachineName === null) return null;
    return createRemoteFileSliceReader({
      herdrClient: this.options.herdrClient, machineName: runtime.machineInfo.hcMachineName,
      machineCode: runtime.summary.machineCode, timeoutSeconds: this.options.remoteExecTimeoutSeconds, queue: this.options.remoteQueue,
    });
  }

  private locateForRuntime(runtime: AgentRuntimeTarget): Promise<SessionLocateResult> {
    if (runtime.terminal === null || runtime.terminal.state === "finished") {
      const persisted = this.options.store.listConversationSessions(runtime.summary.id);
      const current = persisted.find((s) => s.isCurrent) ?? persisted[persisted.length - 1];
      if (current !== undefined && current.filePath !== null) {
        return Promise.resolve({
          kind: "located",
          session: { provider: current.provider, sessionId: current.sessionId, filePath: current.filePath, fullFilePath: current.fullFilePath, fileExists: true },
        });
      }
      return Promise.resolve(runtime.summary.provider === "claude_code" || runtime.summary.provider === "agy" ? { kind: "empty" } : { kind: "unsupported" });
    }
    return this.options.sessionLocator.locate({
      provider: runtime.summary.provider, machineCode: runtime.summary.machineCode,
      hcMachineName: runtime.machineInfo.hcMachineName, machineConnected: runtime.machineInfo.machineConnected,
      rootPid: runtime.terminal.pid ?? null, foregroundPid: runtime.terminal.foreground?.pid ?? null,
      cwd: runtime.terminal.foreground?.cwd ?? runtime.terminal.cwd,
    });
  }

  private persistLocatedSession(agentId: AgentId, session: LocatedSession, title: string | null, recordActivity = false): void {
    this.options.store.upsertConversationSession({
      agentId, sessionId: session.sessionId, provider: session.provider,
      filePath: session.filePath, fullFilePath: session.fullFilePath,
      nowIso: this.now().toISOString(), ...(title !== null ? { title } : {}), markCurrent: true, recordActivity,
    });
  }

  private getOrCreateTail(agentId: AgentId): ActiveConversationTail {
    const existing = this.activeTails.get(agentId);
    if (existing !== undefined) return existing;
    const tail = new ActiveConversationTail({
      agentId, logger: this.options.logger, outputStore: this.outputStore, deliveryMatcher: this.deliveryMatcher,
      ...(this.options.homeDir !== undefined ? { homeDir: this.options.homeDir } : {}), now: this.now,
      warnedUnrecognizedKeys: this.getAgentWarnSet(agentId),
      getRuntime: () => this.options.boardService.getAgentRuntime(agentId),
      locateSession: (runtime) => this.locateForRuntime(runtime),
      getFileReader: (runtime) => this.getFileReader(runtime),
      getProviderReader: (provider) => this.readers.get(provider) ?? null,
      persistSession: (session, title, hasNewActivity) => { this.persistLocatedSession(agentId, session, title, hasNewActivity); },
      snapshotKnownSessionIds: () => this.options.store.listConversationSessions(agentId).map((s) => s.sessionId),
      onConversationSeqAdvanced: (id, seq) => { this.options.boardService.notifyConversationUpdated(id, seq); },
      onEmpty: (id) => { const cur = this.activeTails.get(id); if (cur !== undefined && cur.isIdle()) { cur.dispose(); this.activeTails.delete(id); } },
    });
    this.activeTails.set(agentId, tail);
    return tail;
  }

  private async resolveTargetSessionForGet(runtime: AgentRuntimeTarget, requestedSessionId: ConversationSessionId | undefined) {
    if (requestedSessionId !== undefined) {
      const stored = this.options.store.getConversationSession(runtime.summary.id, requestedSessionId);
      if (stored === null) return { kind: "error" as const, error: { ok: false as const, code: "CONVERSATION_SESSION_NOT_FOUND" as const, agentId: runtime.summary.id, sessionId: requestedSessionId } };
      if (stored.filePath === null) return { kind: "fallback" as const, reason: "file_unavailable" as const, sessionId: stored.sessionId, isCurrent: stored.isCurrent };
      return { kind: "session" as const, session: { provider: stored.provider, sessionId: stored.sessionId, filePath: stored.filePath, fullFilePath: stored.fullFilePath, fileExists: true }, isCurrent: stored.isCurrent };
    }
    const located = await this.locateForRuntime(runtime);
    if (located.kind === "unreachable") return { kind: "error" as const, error: { ok: false as const, code: "MACHINE_UNREACHABLE" as const, machineCode: runtime.summary.machineCode } };
    if (located.kind === "unsupported") return { kind: "fallback" as const, reason: "unsupported_provider" as const, sessionId: null, isCurrent: true };
    if (located.kind === "empty") return { kind: "empty" as const };
    this.persistLocatedSession(runtime.summary.id, located.session, null);
    return { kind: "session" as const, session: located.session, isCurrent: true };
  }

  async getConversation(identity: Identity, input: GetConversationInput): Promise<GetConversationResult> {
    if (!canIdentityReadAgentConversation(identity, input.agentId)) return { ok: false, code: "FORBIDDEN", identity: identity.kind, procedure: "conversations.get" };
    const runtime = this.options.boardService.getAgentRuntime(input.agentId);
    if (runtime === null) return { ok: false, code: "AGENT_NOT_FOUND", agentId: input.agentId };
    const nowDate = this.now();
    const nowIso = nowDate.toISOString();
    const conversationSeq = this.activeTails.get(input.agentId)?.getSeq() ?? 0;
    const targetRes = await this.resolveTargetSessionForGet(runtime, input.sessionId);
    const hasPreviousSessions = this.options.store.listConversationSessions(input.agentId).length > 1;
    if (targetRes.kind === "error") return targetRes.error;
    if (targetRes.kind === "empty" || (targetRes.kind === "session" && !targetRes.session.fileExists && targetRes.isCurrent)) {
      if (input.beforeCursor !== undefined) return { ok: false, code: "INVALID_CURSOR", field: "beforeCursor" };
      const telemetry = buildConversationTelemetry(runtime.terminal, runtime.summary.provider, createRawConversationTelemetry());
      return { ok: true, output: buildEmptyConversationOutput({ agentId: input.agentId, serverTime: nowIso, conversationSeq, hasPreviousSessions, telemetry }) };
    }
    if (targetRes.kind === "fallback") {
      const telemetry = buildConversationTelemetry(runtime.terminal, runtime.summary.provider, createRawConversationTelemetry());
      return { ok: true, output: buildFallbackConversationOutput({ agentId: input.agentId, terminalId: runtime.summary.terminalId, serverTime: nowIso, conversationSeq, hasPreviousSessions, sessionId: targetRes.sessionId, isCurrentSession: targetRes.isCurrent, fallbackReason: targetRes.reason, telemetry }) };
    }
    const fileReader = this.getFileReader(runtime);
    const providerReader = this.readers.get(targetRes.session.provider);
    if (fileReader === null) return { ok: false, code: "MACHINE_UNREACHABLE", machineCode: runtime.summary.machineCode };
    if (providerReader === undefined) {
      const telemetry = buildConversationTelemetry(runtime.terminal, runtime.summary.provider, createRawConversationTelemetry());
      return { ok: true, output: buildFallbackConversationOutput({ agentId: input.agentId, terminalId: runtime.summary.terminalId, serverTime: nowIso, conversationSeq, hasPreviousSessions, sessionId: targetRes.session.sessionId, isCurrentSession: targetRes.isCurrent, fallbackReason: "unsupported_provider", telemetry }) };
    }
    return loadSessionConversationPage({
      input, runtime, session: targetRes.session, isCurrent: targetRes.isCurrent, fileReader, providerReader,
      outputStore: this.outputStore, deliveryMatcher: this.deliveryMatcher, cursorSigner: this.cursorSigner,
      conversationSeq, hasPreviousSessions, nowIso, nowMs: nowDate.getTime(),
      ...(this.options.homeDir !== undefined ? { homeDir: this.options.homeDir } : {}),
      onTitle: (title) => { this.persistLocatedSession(input.agentId, targetRes.session, title); },
      onUnrecognizedRecord: (signal) => {
        logUnrecognizedRecordOnce({ seenKeys: this.getAgentWarnSet(input.agentId), logger: this.options.logger, agentId: input.agentId, session: targetRes.session, signal });
      },
    });
  }

  async listSessions(identity: Identity, agentId: AgentId): Promise<ListSessionsResult> {
    if (!canIdentityReadAgentConversation(identity, agentId)) return { ok: false, code: "FORBIDDEN", identity: identity.kind, procedure: "conversations.listSessions" };
    const runtime = this.options.boardService.getAgentRuntime(agentId);
    if (runtime === null) return { ok: false, code: "AGENT_NOT_FOUND", agentId };
    const located = await this.locateForRuntime(runtime);
    if (located.kind === "located") this.persistLocatedSession(agentId, located.session, null);
    const sessions = this.options.store.listConversationSessions(agentId);
    const current = sessions.find((s) => s.isCurrent) ?? null;
    return { ok: true, output: { agentId, serverTime: this.now().toISOString(), currentSessionId: current?.sessionId ?? null, sessions: toStoredSessionsSummary(sessions) } };
  }

  private async resolveOutputText(
    runtime: AgentRuntimeTarget, ref: OutputSourceRef,
  ): Promise<{ readonly ok: true; readonly text: string | null } | { readonly ok: false; readonly error: ConversationErrorResult }> {
    if (ref.kind === "inline") return { ok: true, text: ref.content };
    const fileReader = this.getFileReader(runtime);
    if (fileReader === null) return { ok: false, error: { ok: false, code: "MACHINE_UNREACHABLE", machineCode: runtime.summary.machineCode } };
    try {
      const text = (await this.readers.get(runtime.summary.provider)?.resolveFullOutput?.(ref, fileReader, this.options.homeDir)) ?? null;
      return { ok: true, text };
    } catch (err: unknown) {
      if (err instanceof RemoteMachineExecError) return { ok: false, error: { ok: false, code: "MACHINE_UNREACHABLE", machineCode: err.machineCode } };
      throw err;
    }
  }

  async getOutput(identity: Identity, input: GetConversationOutputInput): Promise<GetOutputResult> {
    if (!canIdentityReadAgentConversation(identity, input.agentId)) return { ok: false, code: "FORBIDDEN", identity: identity.kind, procedure: "conversations.getOutput" };
    const runtime = this.options.boardService.getAgentRuntime(input.agentId);
    if (runtime === null) return { ok: false, code: "AGENT_NOT_FOUND", agentId: input.agentId };
    const entry = this.outputStore.lookup(input.agentId, input.outputId, input.sessionId);
    if (entry === null) return { ok: false, code: "CONVERSATION_OUTPUT_NOT_FOUND", agentId: input.agentId, outputId: input.outputId };
    let byteOffset = 0;
    if (input.cursor !== undefined) {
      const verified = this.cursorSigner.verify(input.cursor, { scope: "output", agentId: input.agentId, sessionId: entry.sessionId, outputId: entry.outputId });
      if (!verified.ok) return { ok: false, code: "INVALID_CURSOR", field: "cursor" };
      byteOffset = verified.offsetBytes;
    }
    const resolved = await this.resolveOutputText(runtime, entry.ref);
    if (!resolved.ok) return resolved.error;
    if (resolved.text === null) return { ok: false, code: "CONVERSATION_OUTPUT_NOT_FOUND", agentId: input.agentId, outputId: input.outputId };
    const sliced = sliceUtf8TextByBytes(resolved.text, byteOffset, input.maxBytes ?? CONVERSATION_OUTPUT_MAX_BYTES);
    const nextCursor = sliced.hasMore
      ? this.cursorSigner.sign({ scope: "output", agentId: input.agentId, sessionId: entry.sessionId, outputId: entry.outputId }, sliced.nextOffset)
      : null;
    return { ok: true, output: { agentId: input.agentId, sessionId: entry.sessionId, outputId: entry.outputId, content: sliced.content, byteOffset: sliced.byteOffset, totalBytes: sliced.totalBytes, hasMore: sliced.hasMore, nextCursor } };
  }

  getCurrentSessionId(agentId: AgentId): ConversationSessionId | null {
    const live = this.activeTails.get(agentId)?.getCurrentSessionId() ?? null;
    if (live !== null) return live;
    const saved = this.options.store.listConversationSessions(agentId);
    return (saved.find((s) => s.isCurrent) ?? saved.at(-1))?.sessionId ?? null;
  }

  subscribeConversation(agentId: AgentId, afterSeq: number | undefined, signal?: AbortSignal): SubscribeConversationResult {
    const runtime = this.options.boardService.getAgentRuntime(agentId);
    if (runtime === null) return { ok: false, code: "AGENT_NOT_FOUND", agentId };
    if (runtime.summary.machineCode !== LOCAL_MACHINE_CODE && !runtime.machineInfo.machineConnected) {
      return { ok: false, code: "MACHINE_UNREACHABLE", machineCode: runtime.summary.machineCode };
    }
    if (signal?.aborted === true) return { ok: true, stream: emptyConversationStream() };
    const tail = this.getOrCreateTail(agentId);
    return { ok: true, stream: tail.subscribe(afterSeq, signal), ready: tail.waitForInitialAnchor(signal) };
  }

  async capturePreSendWatermark(agentId: AgentId): Promise<PreSendWatermark> {
    const runtime = this.options.boardService.getAgentRuntime(agentId);
    if (runtime === null) return { sessionId: null, byteOffset: null, liveSessionVanished: false, remoteForegroundDead: false };
    const hadPersisted = this.options.store.listConversationSessions(agentId).length > 0;
    const located = await this.locateForRuntime(runtime);
    const remoteForegroundDead = located.kind !== "unreachable" && located.foregroundAlive === false;
    if (located.kind !== "located") {
      return { sessionId: null, byteOffset: null, liveSessionVanished: located.kind === "empty" && hadPersisted, remoteForegroundDead };
    }
    this.persistLocatedSession(agentId, located.session, null);
    const tail = this.activeTails.get(agentId);
    const tailOffset = tail !== undefined && tail.getCurrentSessionId() === located.session.sessionId ? tail.getCurrentByteOffset() : null;
    const fileReader = this.getFileReader(runtime);
    if (!located.session.fileExists) return { sessionId: located.session.sessionId, byteOffset: 0, liveSessionVanished: false, remoteForegroundDead };
    if (fileReader === null) return { sessionId: located.session.sessionId, byteOffset: tailOffset, liveSessionVanished: false, remoteForegroundDead };
    try {
      const st = await fileReader.statFile(located.session.filePath);
      return { sessionId: located.session.sessionId, byteOffset: st.exists ? st.sizeBytes : 0, liveSessionVanished: false, remoteForegroundDead };
    } catch (err: unknown) {
      if (err instanceof RemoteMachineExecError) return { sessionId: located.session.sessionId, byteOffset: tailOffset, liveSessionVanished: false, remoteForegroundDead };
      throw err;
    }
  }

  registerPendingOutboundMessage(params: OutboundMessageTrackParams): void { this.deliveryMatcher.track({ ...params, createdAtMs: this.now().getTime() }); }
  untrackOutboundMessage(agentId: AgentId, messageId: OutboundMessageId): void { this.deliveryMatcher.untrack(agentId, messageId); }
  nudgeAfterSend(agentId: AgentId, preSendSessionId: ConversationSessionId | null): void {
    const tail = this.activeTails.get(agentId);
    if (tail !== undefined) tail.nudge(preSendSessionId === null || preSendSessionId !== tail.getCurrentSessionId());
  }
  trackOutboundMessage(params: OutboundMessageTrackParams): void { this.registerPendingOutboundMessage(params); this.nudgeAfterSend(params.agentId, params.preSendSessionId); }

  close(): void {
    this.unsubscribeLifecycle();
    for (const tail of this.activeTails.values()) tail.dispose();
    this.activeTails.clear();
  }
}

export function createConversationService(options: ConversationServiceOptions): ConversationService {
  return new ConversationServiceImpl(options);
}
