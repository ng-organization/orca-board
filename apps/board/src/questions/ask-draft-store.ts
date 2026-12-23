import type { AskUserQuestionDetail, PendingQuestion, QuestionId } from "@orca-board/contract";
import { ObservableState } from "../shared/store/observable-store.ts";
import { EMPTY_ASK_CARD_DRAFT, type AskCardDraft } from "./ask-user-draft.ts";

/** The same id can come back with different content; that is another question, so the content is part of the key. */
export function askDraftKey(questionId: QuestionId, detail: AskUserQuestionDetail): string {
  return `${questionId}\n${JSON.stringify(detail)}`;
}

/** Half-filled ask cards keyed by question. Memory only. */
export class AskDraftStore extends ObservableState<ReadonlyMap<string, AskCardDraft>> {
  constructor() {
    super(new Map());
  }

  read(key: string): AskCardDraft {
    return this.snapshot.get(key) ?? EMPTY_ASK_CARD_DRAFT;
  }

  update(key: string, change: (prev: AskCardDraft) => AskCardDraft): void {
    this.setSnapshot(new Map(this.snapshot).set(key, change(this.read(key))));
  }

  /** Drops drafts whose question is no longer pending (answered, replaced or withdrawn). */
  keepOnlyPending(questions: readonly PendingQuestion[]): void {
    const pending = new Set(questions.flatMap((q) => (q.askUser !== undefined ? [askDraftKey(q.id, q.askUser)] : [])));
    const kept = [...this.snapshot].filter(([key]) => pending.has(key));
    if (kept.length !== this.snapshot.size) this.setSnapshot(new Map(kept));
  }

  hasUnsent(): boolean {
    return [...this.snapshot.values()].some((card) =>
      Object.values(card.drafts).some((draft) => draft.freeText.trim().length > 0));
  }

  clearAll(): void {
    this.setSnapshot(new Map());
  }
}
