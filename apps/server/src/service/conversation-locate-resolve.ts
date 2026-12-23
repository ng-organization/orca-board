import { LOCAL_MACHINE_CODE, type AgentId, type ConversationSessionId, type ConversationUnknownReason } from "@orca-board/contract";
import type { LocatedSession, SessionLocateResult } from "../adapters/conversation-types.ts";
import type { FileSliceReaderPort } from "../adapters/local-file-slice-reader.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { RemoteMachineExecError } from "../adapters/remote-file-slice-reader.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { AgentRuntimeTarget } from "./board-service.ts";
import type { ConversationErrorResult } from "./conversation-paging.ts";
import { resolveEmptyUnknownReason, toUnknownReason } from "./conversation-unknown-reason.ts";

export interface ResolvedPreSendWatermark {
  readonly sessionId: ConversationSessionId | null;
  readonly byteOffset: number | null;
  readonly liveSessionVanished: boolean;
  readonly remoteForegroundDead: boolean;
  readonly locateUnavailable?: boolean;
}

export type TargetSessionForGetResult =
  | { readonly kind: "error"; readonly error: ConversationErrorResult }
  | {
      readonly kind: "fallback";
      readonly reason: "file_unavailable" | "unsupported_provider";
      readonly sessionId: ConversationSessionId | null;
      readonly isCurrent: boolean;
    }
  /** `unknownReason: null` means the agent really has not spoken yet. */
  | { readonly kind: "empty"; readonly unknownReason: ConversationUnknownReason | null }
  /** `outdatedReason` is set when the latest session could not be looked up and the last known one stands in. */
  | { readonly kind: "session"; readonly session: LocatedSession; readonly isCurrent: boolean; readonly outdatedReason: ConversationUnknownReason | null };

/** Whether a read had to say "not found", or show the last known conversation instead of the latest. */
export function missedLatestSession(target: TargetSessionForGetResult): boolean {
  if (target.kind === "empty") return target.unknownReason !== null;
  return target.kind === "session" && target.outdatedReason !== null;
}

export function findPersistedConversationSession(
  store: StoragePort,
  agentId: AgentId,
): LocatedSession | null {
  const persisted = store.listConversationSessions(agentId);
  const current = persisted.find((s) => s.isCurrent) ?? persisted.at(-1);
  if (current === undefined || current.filePath === null) return null;
  return {
    provider: current.provider,
    sessionId: current.sessionId,
    filePath: current.filePath,
    fullFilePath: current.fullFilePath,
    fileExists: true,
  };
}

export async function resolveTargetSessionForGet(params: {
  readonly runtime: AgentRuntimeTarget;
  readonly requestedSessionId: ConversationSessionId | undefined;
  readonly store: StoragePort;
  readonly logger: ServerLogger;
  readonly locateForRuntime: (runtime: AgentRuntimeTarget) => Promise<SessionLocateResult>;
  readonly getLiveKnownSession: (agentId: AgentId) => LocatedSession | null;
  readonly persistLocatedSession: (agentId: AgentId, session: LocatedSession, title: string | null) => void;
}): Promise<TargetSessionForGetResult> {
  const { runtime, requestedSessionId, store, logger } = params;
  if (requestedSessionId !== undefined) {
    const stored = store.getConversationSession(runtime.summary.id, requestedSessionId);
    if (stored === null) {
      return { kind: "error", error: { ok: false, code: "CONVERSATION_SESSION_NOT_FOUND", agentId: runtime.summary.id, sessionId: requestedSessionId } };
    }
    if (stored.filePath === null) {
      return { kind: "fallback", reason: "file_unavailable", sessionId: stored.sessionId, isCurrent: stored.isCurrent };
    }
    return {
      kind: "session",
      session: { provider: stored.provider, sessionId: stored.sessionId, filePath: stored.filePath, fullFilePath: stored.fullFilePath, fileExists: true },
      isCurrent: stored.isCurrent,
      outdatedReason: null,
    };
  }
  const located = await params.locateForRuntime(runtime);
  if (located.kind === "unreachable") {
    return { kind: "error", error: { ok: false, code: "MACHINE_UNREACHABLE", machineCode: runtime.summary.machineCode } };
  }
  if (located.kind === "temporarily_unavailable") {
    const known = params.getLiveKnownSession(runtime.summary.id) ?? findPersistedConversationSession(store, runtime.summary.id);
    if (known !== null) {
      logger.warn("conversation_locate_degraded_to_known_session", {
        agentId: runtime.summary.id, scope: located.scope, reason: located.reason, sessionId: known.sessionId,
      });
      return { kind: "session", session: known, isCurrent: true, outdatedReason: toUnknownReason(located) };
    }
    logger.warn("conversation_locate_temporarily_unavailable", {
      agentId: runtime.summary.id, scope: located.scope, reason: located.reason, machineCode: runtime.summary.machineCode,
    });
    return located.scope === "remote"
      ? { kind: "error", error: { ok: false, code: "MACHINE_BUSY_TIMEOUT", machineCode: runtime.summary.machineCode } }
      : { kind: "error", error: { ok: false, code: "CONVERSATION_LOCATE_TEMPORARILY_UNAVAILABLE", agentId: runtime.summary.id } };
  }
  if (located.kind === "unsupported") return { kind: "fallback", reason: "unsupported_provider", sessionId: null, isCurrent: true };
  if (located.kind === "empty") {
    const hasStoredSession = store.listConversationSessions(runtime.summary.id).length > 0;
    return { kind: "empty", unknownReason: resolveEmptyUnknownReason(runtime, located, hasStoredSession) };
  }
  params.persistLocatedSession(runtime.summary.id, located.session, null);
  return { kind: "session", session: located.session, isCurrent: true, outdatedReason: null };
}

type PreSendLocateAttempt =
  | { readonly ok: true; readonly located: Exclude<SessionLocateResult, { readonly kind: "temporarily_unavailable" }> }
  | { readonly ok: false; readonly reason: string };

async function locateSafelyForPreSend(
  runtime: AgentRuntimeTarget,
  logger: ServerLogger,
  locateForRuntime: (runtime: AgentRuntimeTarget) => Promise<SessionLocateResult>,
): Promise<PreSendLocateAttempt> {
  try {
    const located = await locateForRuntime(runtime);
    if (located.kind !== "temporarily_unavailable") return { ok: true, located };
    logger.warn("conversation_presend_locate_degraded", {
      agentId: runtime.summary.id, scope: located.scope, reason: located.reason,
    });
    return { ok: false, reason: located.reason };
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : "locate_failed";
    logger.warn("conversation_presend_locate_degraded", {
      agentId: runtime.summary.id,
      scope: runtime.summary.machineCode === LOCAL_MACHINE_CODE ? "local" : "remote",
      reason,
    });
    return { ok: false, reason };
  }
}

type ByteOffsetReadResult =
  | { readonly ok: true; readonly byteOffset: number | null }
  | { readonly ok: false; readonly reason: string };

async function readSessionByteOffset(
  runtime: AgentRuntimeTarget,
  session: LocatedSession,
  fileReader: FileSliceReaderPort | null,
  tailOffset: number | null,
  logger: ServerLogger,
): Promise<ByteOffsetReadResult> {
  if (!session.fileExists) return { ok: true, byteOffset: 0 };
  if (fileReader === null) return { ok: true, byteOffset: tailOffset };
  try {
    const st = await fileReader.statFile(session.filePath);
    return { ok: true, byteOffset: st.exists ? st.sizeBytes : 0 };
  } catch (err: unknown) {
    if (err instanceof RemoteMachineExecError) return { ok: true, byteOffset: tailOffset };
    const reason = err instanceof Error ? err.message : "stat_failed";
    logger.warn("conversation_presend_stat_degraded", {
      agentId: runtime.summary.id,
      sessionId: session.sessionId,
      scope: runtime.summary.machineCode === LOCAL_MACHINE_CODE ? "local" : "remote",
      reason,
    });
    return { ok: false, reason };
  }
}

export async function resolvePreSendWatermark(params: {
  readonly runtime: AgentRuntimeTarget;
  readonly hadPersisted: boolean;
  readonly logger: ServerLogger;
  readonly locateForRuntime: (runtime: AgentRuntimeTarget) => Promise<SessionLocateResult>;
  readonly persistLocatedSession: (session: LocatedSession) => void;
  readonly getTailByteOffset: (sessionId: ConversationSessionId) => number | null;
  readonly getFileReader: (runtime: AgentRuntimeTarget) => FileSliceReaderPort | null;
}): Promise<ResolvedPreSendWatermark> {
  const attempt = await locateSafelyForPreSend(params.runtime, params.logger, params.locateForRuntime);
  if (!attempt.ok) {
    return { sessionId: null, byteOffset: null, liveSessionVanished: false, remoteForegroundDead: false, locateUnavailable: true };
  }
  const { located } = attempt;
  const remoteForegroundDead = located.kind !== "unreachable" && located.foregroundAlive === false;
  if (located.kind !== "located") {
    return {
      sessionId: null, byteOffset: null,
      liveSessionVanished: located.kind === "empty" && params.hadPersisted,
      remoteForegroundDead, locateUnavailable: false,
    };
  }
  params.persistLocatedSession(located.session);
  const offsetRes = await readSessionByteOffset(
    params.runtime,
    located.session,
    params.getFileReader(params.runtime),
    params.getTailByteOffset(located.session.sessionId),
    params.logger,
  );
  if (!offsetRes.ok) {
    return {
      sessionId: located.session.sessionId,
      byteOffset: null,
      liveSessionVanished: false,
      remoteForegroundDead,
      locateUnavailable: true,
    };
  }
  return {
    sessionId: located.session.sessionId,
    byteOffset: offsetRes.byteOffset,
    liveSessionVanished: false,
    remoteForegroundDead,
    locateUnavailable: false,
  };
}
