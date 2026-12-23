import {
  ConversationUnknownReasonSchema,
  type AgentId,
  type ConversationBlock,
  type ConversationSessionId,
  type ConversationUnknownReason,
} from "@orca-board/contract";
import type { SessionLocateResult } from "../adapters/conversation-types.ts";
import type { StoredConversationSession } from "../adapters/sqlite-store.ts";
import type { AgentRuntimeTarget } from "./board-service.ts";

type LocateFailure = Extract<SessionLocateResult, { readonly kind: "temporarily_unavailable" }>;
type LocateEmpty = Extract<SessionLocateResult, { readonly kind: "empty" }>;

/** Replaces the locator's free-text failure with a fixed word; the original text only goes to the log. */
export function toUnknownReason(located: Pick<LocateFailure, "scope" | "reason">): ConversationUnknownReason {
  const known = ConversationUnknownReasonSchema.safeParse(located.reason);
  if (known.success) return known.data;
  return located.scope === "local" ? "local_probe_failed" : "remote_script_failed";
}

/**
 * Tells "really has not spoken" (`null`) from "could not be found" (a reason)
 * when no session was located.
 */
export function resolveEmptyUnknownReason(
  runtime: AgentRuntimeTarget,
  located: LocateEmpty,
  hasStoredSession: boolean,
): ConversationUnknownReason | null {
  if (located.reason === "agent_exited") return located.reason;
  const neverSpoke = runtime.summary.turnSeq === 0 && !hasStoredSession;
  if (located.foregroundAlive !== true) return neverSpoke ? null : "missing_pid";
  if (runtime.summary.provider === "claude_code") return located.reason ?? "registration_not_found";
  // A freshly started agy has no lock file until its first message.
  return neverSpoke ? null : "session_lock_not_found";
}

/** Whether a page opened now would say "not found", or show the last known conversation as possibly outdated. */
export function pageShowsMiss(runtime: AgentRuntimeTarget, located: SessionLocateResult, hasStoredSession: boolean): boolean {
  if (located.kind === "temporarily_unavailable") return hasStoredSession;
  return located.kind === "empty" && resolveEmptyUnknownReason(runtime, located, hasStoredSession) !== null;
}

export function hasAgentReply(blocks: readonly ConversationBlock[]): boolean {
  return blocks.some((block) =>
    block.kind === "assistant_reply" ? !block.isError : block.kind === "thinking" || block.kind === "tool_call");
}

/**
 * Per-agent memory of what reads have shown: which sessions had content (so a
 * file that disappears later is not taken for "never spoke"), and whether the
 * last read could not find the latest session (so the live tail keeps looking).
 */
export class ConversationReadHistory {
  private readonly contentRead = new Map<AgentId, Set<ConversationSessionId>>();
  private readonly missed = new Set<AgentId>();

  markContentRead(agentId: AgentId, sessionId: ConversationSessionId): void {
    const seen = this.contentRead.get(agentId);
    if (seen === undefined) this.contentRead.set(agentId, new Set([sessionId]));
    else seen.add(sessionId);
  }

  /** Falls back to traces only left by reading the file: a title, or activity after the session was first stored. */
  hadContent(agentId: AgentId, sessionId: ConversationSessionId, stored: StoredConversationSession | null): boolean {
    if (this.contentRead.get(agentId)?.has(sessionId) === true) return true;
    return stored !== null && (stored.title !== null || stored.lastActivityAt > stored.startedAt);
  }

  setMissed(agentId: AgentId, missed: boolean): void {
    if (missed) this.missed.add(agentId);
    else this.missed.delete(agentId);
  }

  isMissed(agentId: AgentId): boolean { return this.missed.has(agentId); }

  delete(agentId: AgentId): void {
    this.contentRead.delete(agentId);
    this.missed.delete(agentId);
  }
}
