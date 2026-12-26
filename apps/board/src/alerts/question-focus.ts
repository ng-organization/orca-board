import type { AgentId, AlertNavigationTarget, PendingQuestion, QuestionId } from "@orca-board/contract";
import { useEffect } from "react";
import { ObservableState } from "../shared/store/observable-store.ts";
import type { QuestionStoreSnapshot } from "../questions/question-store.ts";

/** The question a tapped alert named (#1403). It only changes which card is shown; it never opens a conversation. */
export interface QuestionFocus {
  readonly agentId: AgentId;
  readonly questionId: QuestionId;
}

function isDockQuestion(question: PendingQuestion): boolean {
  return question.kind === "approval" || question.kind === "ask_user";
}

function isFocused(question: PendingQuestion, focus: QuestionFocus): boolean {
  return question.id === focus.questionId && question.agentId === focus.agentId;
}

class QuestionFocusStore extends ObservableState<QuestionFocus | null> {
  private readonly latestListeners = new Set<(agentId: AgentId) => void>();
  private readonly closeOverlayListeners = new Set<() => void>();

  constructor() {
    super(null);
  }

  private replace(next: QuestionFocus | null): void {
    if (next !== this.snapshot) this.setSnapshot(next);
  }

  /** An alert was tapped: show its question, and bring an already open conversation back to its latest message. */
  followAlert(target: AlertNavigationTarget): void {
    this.replace(target.questionId === null ? null : { agentId: target.agentId, questionId: target.questionId });
    for (const listener of this.closeOverlayListeners) listener();
    if (target.focus !== "waiting") return;
    for (const listener of this.latestListeners) listener(target.agentId);
  }

  /**
   * Drops the focus when a question list no longer holds it. `atRequest` is the focus as it was when that list was
   * asked for: a list asked for before the tap may simply be too old to know the question.
   */
  settle(atRequest: QuestionFocus | null, questions: readonly PendingQuestion[]): void {
    if (atRequest === null || atRequest !== this.snapshot) return;
    if (!questions.some((question) => isFocused(question, atRequest))) this.replace(null);
  }

  leaveAgent(agentId: AgentId): void {
    if (this.snapshot?.agentId === agentId) this.replace(null);
  }

  subscribeShowLatest(listener: (agentId: AgentId) => void): () => void {
    this.latestListeners.add(listener);
    return () => { this.latestListeners.delete(listener); };
  }

  subscribeCloseOverlays(listener: () => void): () => void {
    this.closeOverlayListeners.add(listener);
    return () => { this.closeOverlayListeners.delete(listener); };
  }
}

/** One per page, like the address bar the alert link comes from. */
export const questionFocus = new QuestionFocusStore();

/** While the focused question is pending, the other cards of the same AI step back; otherwise nothing changes. */
export function applyQuestionFocus(snapshot: QuestionStoreSnapshot, focus: QuestionFocus | null): QuestionStoreSnapshot {
  if (focus === null || !snapshot.questions.some((question) => isDockQuestion(question) && isFocused(question, focus))) {
    return snapshot;
  }
  const questions = snapshot.questions.filter(
    (question) => question.agentId !== focus.agentId || !isDockQuestion(question) || isFocused(question, focus),
  );
  return { ...snapshot, questions };
}

/** The focus ends when the owner leaves the AI it belongs to. */
export function useQuestionFocusEndsOnLeave(visibleAgentId: AgentId | null): void {
  useEffect(() => {
    if (visibleAgentId === null) return;
    return () => { questionFocus.leaveAgent(visibleAgentId); };
  }, [visibleAgentId]);
}
