import type {
  AskUserAnswerEntry,
  AskUserQuestionDetail,
  AskUserQuestionItem,
  PendingQuestion,
  QuestionId,
  SubmitQuestionAnswerPayload,
} from "@orca-board/contract";
import type { HandoffAskCard } from "../conversation/delivery/sw-draft-handoff.ts";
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
export interface AskCardDraft {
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

/** The same id can come back with different content; whitespace and wrap offsets follow terminal width and do not make it a new card. */
export function askDraftKey(questionId: QuestionId, detail: AskUserQuestionDetail): string {
  const stripWhitespace = (text: string): string => text.replace(/\s+/gu, "");
  const normalizedItems = detail.items.map((item) => [
    stripWhitespace(item.question),
    item.multiSelect,
    item.allowFreeText,
    item.header !== undefined ? stripWhitespace(item.header) : null,
    item.options.map((option) => [
      stripWhitespace(option.label),
      stripWhitespace(option.description ?? ""),
      option.recommended === true,
    ]),
  ]);
  return `${questionId}\n${JSON.stringify(normalizedItems)}`;
}

function cardHasFreeText(card: AskCardDraft): boolean {
  return Object.values(card.drafts).some((draft) => draft.freeText.trim().length > 0);
}

function toHandoffAskCard(card: AskCardDraft): HandoffAskCard {
  const drafts: Record<string, { readonly selectedLabels: string[]; readonly freeText: string }> = {};
  for (const [stepKey, item] of Object.entries(card.drafts)) {
    drafts[stepKey] = { selectedLabels: [...item.selectedLabels], freeText: item.freeText };
  }
  return { stepIndex: card.stepIndex, drafts };
}

function fromHandoffAskCard(entry: HandoffAskCard): AskCardDraft | null {
  const drafts: Record<number, AskItemDraft> = {};
  for (const [stepKey, item] of Object.entries(entry.drafts)) {
    const idx = Number.parseInt(stepKey, 10);
    if (!Number.isInteger(idx) || idx < 0 || String(idx) !== stepKey) continue;
    drafts[idx] = { selectedLabels: [...item.selectedLabels], freeText: item.freeText };
  }
  const restored: AskCardDraft = { stepIndex: entry.stepIndex, drafts };
  return cardHasFreeText(restored) ? restored : null;
}

/** Half-filled ask cards keyed by question. Memory only. */
export class AskDraftStore extends ObservableState<ReadonlyMap<string, AskCardDraft>> {
  private readonly touchedKeys = new Set<string>();
  private mutationSeq = 0;

  constructor() {
    super(new Map());
  }

  read(key: string): AskCardDraft {
    return this.snapshot.get(key) ?? EMPTY_ASK_CARD_DRAFT;
  }

  update(key: string, change: (prev: AskCardDraft) => AskCardDraft): void {
    this.touchedKeys.add(key);
    this.mutationSeq += 1;
    this.setSnapshot(new Map(this.snapshot).set(key, change(this.read(key))));
  }

  ownerMutationSeq(): number {
    return this.mutationSeq;
  }

  exportForHandoff(): Readonly<Record<string, HandoffAskCard>> {
    const out: Record<string, HandoffAskCard> = {};
    for (const [key, card] of this.snapshot) {
      if (cardHasFreeText(card)) out[key] = toHandoffAskCard(card);
    }
    return out;
  }

  restoreFromHandoff(entries: Readonly<Record<string, HandoffAskCard>>): void {
    const nextMap = new Map(this.snapshot);
    let changed = false;
    for (const [key, entry] of Object.entries(entries)) {
      if (this.touchedKeys.has(key) || this.snapshot.has(key)) continue;
      const restored = fromHandoffAskCard(entry);
      if (restored === null) continue;
      nextMap.set(key, restored);
      changed = true;
    }
    if (changed) this.setSnapshot(nextMap);
  }

  /** Drops drafts whose question is no longer pending (answered, replaced or withdrawn). */
  keepOnlyPending(questions: readonly PendingQuestion[]): void {
    const pending = new Set(questions.flatMap((q) => (q.askUser !== undefined ? [askDraftKey(q.id, q.askUser)] : [])));
    const kept = [...this.snapshot].filter(([key]) => pending.has(key));
    if (kept.length !== this.snapshot.size) {
      this.mutationSeq += 1;
      this.setSnapshot(new Map(kept));
    }
  }

  hasUnsent(): boolean {
    return [...this.snapshot.values()].some(cardHasFreeText);
  }

  clearAll(): void {
    this.touchedKeys.clear();
    this.mutationSeq = 0;
    this.setSnapshot(new Map());
  }
}
