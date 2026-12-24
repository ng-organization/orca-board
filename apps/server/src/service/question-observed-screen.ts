import type {
  ApprovalAnswerPayload,
  ApprovalQuestionDetail,
  AskUserAnswerEntry,
  AskUserQuestionItem,
  ObservedScreenMismatchReason,
} from "@orca-board/contract";
import {
  matchesApprovalPromptHeader,
  matchesQuestionText,
  parseActivePromptFromScreen,
  type ParsedActivePrompt,
  type ParsedScreenOption,
} from "./question-observed-screen-parse.ts";
import type { FileChangeEvidence } from "./question-observed-command-match.ts";

const ALLOW_ONCE_LABEL_RE = /^(?:yes|allow|allow once|yes,\s*allow once)$/iu;
const DENY_LABEL_RE = /^(?:no\b|deny\b)/iu;
// Matches English and CJK ("提交", "确认", "下一步") submit rows using escapes for lint rule compliance.
const SUBMIT_ROW_EXACT_RE =
  /^(?:submit|confirm|done|next|\u63d0\u4ea4|\u786e\u8ba4|\u4e0b\u4e00\u6b65)$/iu;
const UNEDITED_FREE_TEXT_PLACEHOLDER_RE = /^type something(?: else)?\.?$/iu;

export type ScreenKeyPlanResult =
  | { readonly ok: true; readonly keys: readonly string[] }
  | { readonly ok: false; readonly reason: ObservedScreenMismatchReason };

function buildMoveKeys(fromIndex: number, toIndex: number): string[] {
  if (toIndex > fromIndex) {
    return Array.from({ length: toIndex - fromIndex }, () => "down");
  }
  if (toIndex < fromIndex) {
    return Array.from({ length: fromIndex - toIndex }, () => "up");
  }
  return [];
}

function resolveSingleCursorIndex(
  options: readonly ParsedScreenOption[],
): number | null {
  const cursors = options.filter((opt) => opt.hasCursor);
  return cursors.length === 1 ? (cursors[0]?.index ?? null) : null;
}

function buildMultiSelectKeys(
  item: AskUserQuestionItem,
  screenOptions: readonly ParsedScreenOption[],
  selectedLabels: readonly string[],
  cursorIndex: number,
): ScreenKeyPlanResult {
  for (let idx = 0; idx < item.options.length; idx += 1) {
    const checked = screenOptions[idx]?.checked;
    if (checked === null || checked === undefined) {
      return { ok: false, reason: "option_missing" };
    }
  }
  const submitRow = screenOptions.find(
    (opt) =>
      opt.index >= item.options.length &&
      opt.optionNumber === null &&
      opt.checked === null &&
      SUBMIT_ROW_EXACT_RE.test(opt.cleanLabel),
  );
  if (submitRow === undefined) {
    return { ok: false, reason: "option_missing" };
  }
  for (let idx = item.options.length; idx < submitRow.index; idx += 1) {
    const extraOpt = screenOptions[idx];
    if (
      extraOpt === undefined ||
      extraOpt.checked === true ||
      !UNEDITED_FREE_TEXT_PLACEHOLDER_RE.test(extraOpt.cleanLabel)
    ) {
      return { ok: false, reason: "option_order_mismatch" };
    }
  }
  const wanted = new Set(selectedLabels);
  const keys: string[] = [];
  let current = cursorIndex;
  for (const [idx, itemOpt] of item.options.entries()) {
    const shouldBeChecked = wanted.has(itemOpt.label);
    const isChecked = screenOptions[idx]?.checked === true;
    if (shouldBeChecked !== isChecked) {
      keys.push(...buildMoveKeys(current, idx), "space");
      current = idx;
    }
  }
  keys.push(...buildMoveKeys(current, submitRow.index), "enter");
  return { ok: true, keys };
}

export function planAskUserKeysForScreen(
  rawScreen: string,
  item: AskUserQuestionItem,
  entry: AskUserAnswerEntry,
): ScreenKeyPlanResult {
  const parsed = parseActivePromptFromScreen(rawScreen);
  if (parsed === null) return { ok: false, reason: "prompt_not_on_screen" };
  return planAskUserKeysForPrompt(parsed, item, entry);
}

export function planAskUserKeysForPrompt(
  parsed: ParsedActivePrompt,
  item: AskUserQuestionItem,
  entry: AskUserAnswerEntry,
): ScreenKeyPlanResult {
  if (!matchesQuestionText(parsed.aboveLines, item.question)) {
    return { ok: false, reason: "question_mismatch" };
  }
  const screenLabels = new Set(parsed.options.map((o) => o.cleanLabel));
  if (item.options.some((opt) => !screenLabels.has(opt.label.trim()))) {
    return { ok: false, reason: "option_missing" };
  }
  if (
    parsed.options.length < item.options.length ||
    item.options.some((opt, idx) => parsed.options[idx]?.cleanLabel !== opt.label.trim())
  ) {
    return { ok: false, reason: "option_order_mismatch" };
  }
  const cursorIndex = resolveSingleCursorIndex(parsed.options);
  if (cursorIndex === null) return { ok: false, reason: "cursor_not_found" };

  if (!item.multiSelect) {
    const chosen = entry.selectedLabels[0];
    const targetIndex = item.options.findIndex((opt) => opt.label === chosen);
    if (targetIndex < 0) return { ok: false, reason: "option_missing" };
    return { ok: true, keys: [...buildMoveKeys(cursorIndex, targetIndex), "enter"] };
  }
  return buildMultiSelectKeys(item, parsed.options, entry.selectedLabels, cursorIndex);
}

export function planApprovalKeysForScreen(
  rawScreen: string,
  detail: ApprovalQuestionDetail,
  payload: ApprovalAnswerPayload,
  fileChange?: FileChangeEvidence,
): ScreenKeyPlanResult {
  const parsed = parseActivePromptFromScreen(rawScreen);
  if (parsed === null) return { ok: false, reason: "prompt_not_on_screen" };
  if (!matchesApprovalPromptHeader(parsed.aboveLines, detail, fileChange)) {
    return { ok: false, reason: "command_mismatch" };
  }
  const allowOnce = parsed.options.find((opt) => ALLOW_ONCE_LABEL_RE.test(opt.cleanLabel));
  const denyOpt = parsed.options.find((opt) => DENY_LABEL_RE.test(opt.cleanLabel));
  if (allowOnce === undefined || denyOpt === undefined || allowOnce.index === denyOpt.index) {
    return { ok: false, reason: "approval_options_mismatch" };
  }
  const cursorIndex = resolveSingleCursorIndex(parsed.options);
  if (cursorIndex === null) return { ok: false, reason: "cursor_not_found" };

  let targetIndex = payload.decision === "allow" ? allowOnce.index : denyOpt.index;
  const firstSugIdx = payload.selectedSuggestionIndexes?.[0];
  if (payload.decision === "allow" && firstSugIdx !== undefined) {
    const sug = detail.suggestions.find((s) => s.index === firstSugIdx);
    const matched =
      sug !== undefined
        ? parsed.options.find(
            (o) => o.index !== denyOpt.index && o.cleanLabel === sug.label.trim(),
          )
        : undefined;
    if (matched === undefined) return { ok: false, reason: "option_missing" };
    targetIndex = matched.index;
  }
  return { ok: true, keys: [...buildMoveKeys(cursorIndex, targetIndex), "enter"] };
}

export function isSameAskItemStillOnScreen(
  rawScreen: string,
  item: AskUserQuestionItem,
): boolean {
  const parsed = parseActivePromptFromScreen(rawScreen);
  if (parsed === null || !matchesQuestionText(parsed.aboveLines, item.question)) {
    return false;
  }
  return (
    parsed.options.length >= item.options.length &&
    item.options.every((opt, idx) => parsed.options[idx]?.cleanLabel === opt.label.trim())
  );
}

export function isSameApprovalStillOnScreen(
  rawScreen: string,
  detail: ApprovalQuestionDetail,
  fileChange?: FileChangeEvidence,
): boolean {
  const parsed = parseActivePromptFromScreen(rawScreen);
  if (parsed === null || !matchesApprovalPromptHeader(parsed.aboveLines, detail, fileChange)) {
    return false;
  }
  const allowOnce = parsed.options.find((opt) => ALLOW_ONCE_LABEL_RE.test(opt.cleanLabel));
  const denyOpt = parsed.options.find((opt) => DENY_LABEL_RE.test(opt.cleanLabel));
  return allowOnce !== undefined && denyOpt !== undefined;
}
