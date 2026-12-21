import type { AgentId, ConversationSessionId } from "@orca-board/contract";
import type { LocatedSession, SessionLocateResult } from "../adapters/conversation-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { AgentRuntimeTarget } from "./board-service.ts";
import type { ConversationErrorResult } from "./conversation-paging.ts";

export type TargetSessionForGetResult =
  | { readonly kind: "error"; readonly error: ConversationErrorResult }
  | {
      readonly kind: "fallback";
      readonly reason: "file_unavailable" | "unsupported_provider";
      readonly sessionId: ConversationSessionId | null;
      readonly isCurrent: boolean;
    }
  | { readonly kind: "empty" }
  | { readonly kind: "session"; readonly session: LocatedSession; readonly isCurrent: boolean };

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
      return { kind: "session", session: known, isCurrent: true };
    }
    logger.warn("conversation_locate_temporarily_unavailable", {
      agentId: runtime.summary.id, scope: located.scope, reason: located.reason, machineCode: runtime.summary.machineCode,
    });
    return located.scope === "remote"
      ? { kind: "error", error: { ok: false, code: "MACHINE_BUSY_TIMEOUT", machineCode: runtime.summary.machineCode } }
      : { kind: "error", error: { ok: false, code: "CONVERSATION_LOCATE_TEMPORARILY_UNAVAILABLE", agentId: runtime.summary.id } };
  }
  if (located.kind === "unsupported") return { kind: "fallback", reason: "unsupported_provider", sessionId: null, isCurrent: true };
  if (located.kind === "empty") return { kind: "empty" };
  params.persistLocatedSession(runtime.summary.id, located.session, null);
  return { kind: "session", session: located.session, isCurrent: true };
}
