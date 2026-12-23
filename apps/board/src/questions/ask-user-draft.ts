import type {
  AskUserAnswerEntry,
  AskUserQuestionDetail,
  AskUserQuestionItem,
  PendingQuestion,
  QuestionId,
  SubmitQuestionAnswerPayload,
} from "@orca-board/contract";
import { ObservableState } from "../shared/store/observable-store.ts";

export interface AskItemDraft {
  readonly selectedLabels: readonly string[];
  readonly freeText: string;
}

export const EMPTY_ASK_DRAFT: AskItemDraft = {
  selectedLabels: [],
  freeText: "",
};

/** One ask card: the step it is turned to, and what is filled in on each step. */
interface AskCardDraft {
  readonly stepIndex: number;
  readonly drafts: Readonly<Record<number, AskItemDraft>>;
}

const EMPTY_ASK_CARD_DRAFT: AskCardDraft = { stepIndex: 0, drafts: {} };

export function isAskDraftAnswered(draft: AskItemDraft): boolean {
  return draft.selectedLabels.length > 0 || draft.freeText.trim().length > 0;
}

export function countUnansweredAskItems(
  items: readonly AskUserQuestionItem[],
  drafts: Readonly<Record<number, AskItemDraft>>,
): number {
  let count = 0;
  for (let i = 0; i < items.length; i += 1) {
    if (!isAskDraftAnswered(drafts[i] ?? EMPTY_ASK_DRAFT)) {
      count += 1;
    }
  }
  return count;
}

export function toggleAskOptionInDraft(
  draft: AskItemDraft,
  label: string,
  multiSelect: boolean,
): AskItemDraft {
  if (!multiSelect) {
    const already = draft.selectedLabels.includes(label);
    return { selectedLabels: already ? [] : [label], freeText: "" };
  }
  const exists = draft.selectedLabels.includes(label);
  const nextLabels = exists
    ? draft.selectedLabels.filter((entry) => entry !== label)
    : [...draft.selectedLabels, label];
  return { ...draft, selectedLabels: nextLabels };
}

export function updateAskFreeTextInDraft(
  draft: AskItemDraft,
  nextText: string,
  multiSelect: boolean,
): AskItemDraft {
  if (!multiSelect && nextText.trim().length > 0) {
    return { selectedLabels: [], freeText: nextText };
  }
  return { ...draft, freeText: nextText };
}

export function buildAskUserSubmitPayload(
  items: readonly AskUserQuestionItem[],
  drafts: Readonly<Record<number, AskItemDraft>>,
): SubmitQuestionAnswerPayload | null {
  const answers: AskUserAnswerEntry[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item === undefined) continue;
    const draft = drafts[i] ?? EMPTY_ASK_DRAFT;
    const trimmed = draft.freeText.trim();
    if (draft.selectedLabels.length === 0 && trimmed.length === 0) {
      return null;
    }
    answers.push({
      question: item.question,
      selectedLabels: [...draft.selectedLabels],
      ...(trimmed.length > 0 ? { freeText: trimmed } : {}),
    });
  }
  return { kind: "ask_user", answers };
}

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
