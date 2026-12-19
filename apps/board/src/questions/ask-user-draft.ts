import type {
  AskUserAnswerEntry,
  AskUserQuestionItem,
  SubmitQuestionAnswerPayload,
} from "@orca-board/contract";

export interface AskItemDraft {
  readonly selectedLabels: readonly string[];
  readonly freeText: string;
}

export const EMPTY_ASK_DRAFT: AskItemDraft = {
  selectedLabels: [],
  freeText: "",
};

export function isAskDraftAnswered(draft: AskItemDraft): boolean {
  return draft.selectedLabels.length > 0 || draft.freeText.trim().length > 0;
}

export function hasAskDraftFreeText(
  items: readonly AskUserQuestionItem[],
  drafts: Readonly<Record<number, AskItemDraft>>,
): boolean {
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item === undefined || !item.allowFreeText) continue;
    const draft = drafts[i];
    if (draft !== undefined && draft.freeText.trim().length > 0) return true;
  }
  return false;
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
