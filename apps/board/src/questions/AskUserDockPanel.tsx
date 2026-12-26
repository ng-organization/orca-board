import type { AskUserOption, AskUserQuestionDetail, AskUserQuestionItem, PendingQuestion, QuestionId, SubmitQuestionAnswerPayload } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { Fragment, useEffect, useRef, useState, useSyncExternalStore, type ReactElement, type RefObject } from "react";
import type { ComposerQuote } from "../conversation/composer/composer-quote-format.ts";
import { mergeClassNames } from "../shared/shell/class-names.ts";
import { DockFallbackScreenPre, DockManualTerminalNotice, DockPanelShell, DockSecondaryTerminalButton } from "./ApprovalDockPanel.tsx";
import { splitPlainTextHttpUrls } from "./plain-text-http-urls.ts";
import {
  AskDraftStore, EMPTY_ASK_DRAFT, askDraftKey, buildAskUserSubmitPayload, countUnansweredAskItems,
  isAskDraftAnswered, toggleAskOptionInDraft, updateAskFreeTextInDraft, type AskItemDraft,
} from "./ask-user-draft.ts";
import type { DockCardSwapGuardHandlers } from "./dock-card-swap-guard.ts";

export interface AskUserDockPanelProps {
  readonly locale: Locale;
  readonly question: PendingQuestion;
  readonly detail: AskUserQuestionDetail;
  readonly isSubmitting: boolean;
  readonly quotes: readonly ComposerQuote[];
  readonly onRemoveQuote: (index: number) => void;
  readonly onSubmitAnswer: (questionId: QuestionId, answer: SubmitQuestionAnswerPayload) => void;
  readonly onOpenTerminal: () => void;
  /** Where half-filled cards are kept; without it the draft lives and dies with this panel. */
  readonly draftStore?: AskDraftStore | undefined;
  readonly swapGuard?: DockCardSwapGuardHandlers | undefined;
}

function ensureOptionRowVisible(container: HTMLElement | null, target: HTMLElement): void {
  if (container === null || container.scrollHeight <= container.clientHeight) return;
  const containerRect = container.getBoundingClientRect();
  const rowEl = target.closest('[data-testid^="ask-option-"]') ?? target.closest("label") ?? target;
  const rowRect = rowEl.getBoundingClientRect();
  if (rowRect.top < containerRect.top) {
    container.scrollTop -= containerRect.top - rowRect.top;
  } else if (rowRect.bottom > containerRect.bottom) {
    container.scrollTop += rowRect.bottom - containerRect.bottom;
  }
}

function useKeepFocusedOptionVisibleOnResize(listRef: RefObject<HTMLDivElement | null>, stepIndex: number): void {
  useEffect(() => {
    const container = listRef.current;
    if (container === null) return;
    let rafId: number | null = null;
    const syncActiveRow = (): void => {
      const el = listRef.current;
      if (el === null) return;
      const active = el.ownerDocument.activeElement;
      if (active instanceof HTMLElement && el.contains(active)) {
        ensureOptionRowVisible(el, active);
      }
    };
    const onViewportResize = (): void => {
      syncActiveRow();
      if (typeof requestAnimationFrame === "function") {
        if (rafId !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
        rafId = requestAnimationFrame(() => { rafId = null; syncActiveRow(); });
      }
    };
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(syncActiveRow) : null;
    observer?.observe(container);
    const vv = typeof window !== "undefined" ? (window.visualViewport ?? null) : null;
    vv?.addEventListener("resize", onViewportResize);
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
      observer?.disconnect();
      vv?.removeEventListener("resize", onViewportResize);
    };
  }, [listRef, stepIndex]);
}

interface OptionControlIndicatorProps { readonly multiSelect: boolean; readonly checked: boolean }
function OptionControlIndicator({ multiSelect, checked }: OptionControlIndicatorProps): ReactElement {
  if (!multiSelect) {
    return (
      <span aria-hidden="true" className={mergeClassNames("mt-1 inline-flex size-4 shrink-0 items-center justify-center rounded-full border border-solid", checked ? "border-text-primary" : "border-border-strong")}>
        {checked ? <span className="size-2 rounded-full bg-text-primary" /> : null}
      </span>
    );
  }
  return (
    <span aria-hidden="true" className={mergeClassNames("mt-1 inline-flex size-4 shrink-0 items-center justify-center rounded-sm border border-solid", checked ? "border-text-primary bg-text-primary text-text-on-accent" : "border-border-strong bg-transparent text-transparent")}>
      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round">
        <polyline points="20 6 9 17 4 12" />
      </svg>
    </span>
  );
}

function collapseAskDisplayNewlines(raw: string): string {
  return raw.replace(/\r\n?/gu, "\n").replace(/\n(?:[ \t]*\n){2,}/gu, "\n\n");
}

function AskPlainTextWithLinks(props: {
  readonly locale: Locale;
  readonly text: string;
  readonly wrapOffsets?: readonly number[] | undefined;
}): ReactElement {
  const { locale, text, wrapOffsets } = props;
  const parts = splitPlainTextHttpUrls(collapseAskDisplayNewlines(text), wrapOffsets);
  const keyedParts: { readonly key: string; readonly part: (typeof parts)[number] }[] = [];
  let offset = 0;
  for (const part of parts) {
    keyedParts.push({ key: `${part.kind}-${String(offset)}`, part });
    offset += part.value.length;
  }
  return (
    <>
      {keyedParts.map(({ key, part }) =>
        part.kind === "url" ? (
          <a
            key={key}
            href={part.value}
            target="_blank"
            rel="noopener noreferrer"
            className="underline decoration-border-strong underline-offset-2 hover:text-text-primary"
            onClick={(event) => {
              event.stopPropagation();
            }}
          >
            {t(locale, "questions.raw_text", { text: part.value })}
          </a>
        ) : (
          <Fragment key={key}>{t(locale, "questions.raw_text", { text: part.value })}</Fragment>
        ),
      )}
    </>
  );
}

function AskOptionLabelRow({ locale, option }: { readonly locale: Locale; readonly option: AskUserOption }): ReactElement {
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-1.5">
      <span className="min-w-0 wrap-anywhere">{t(locale, "questions.raw_text", { text: option.label })}</span>
      {option.recommended === true ? (
        <span className="inline-flex shrink-0 items-center rounded-full bg-bg-raised px-2 py-0.5 text-caption leading-tight font-medium text-text-primary">
          {t(locale, "questions.ask_recommended_badge")}
        </span>
      ) : null}
    </span>
  );
}

function AskOptionDescription(props: {
  readonly id?: string | undefined;
  readonly locale: Locale;
  readonly description: string;
  readonly wrapOffsets?: readonly number[] | undefined;
}): ReactElement {
  return (
    <span
      id={props.id}
      className="text-caption leading-tight whitespace-pre-line wrap-anywhere text-text-muted"
    >
      <AskPlainTextWithLinks locale={props.locale} text={props.description} wrapOffsets={props.wrapOffsets} />
    </span>
  );
}

function AskOptionBody({ locale, option }: { readonly locale: Locale; readonly option: AskUserOption }): ReactElement {
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      <AskOptionLabelRow locale={locale} option={option} />
      {option.description !== undefined && option.description.length > 0 ? (
        <AskOptionDescription locale={locale} description={option.description} wrapOffsets={option.descriptionWrapOffsets} />
      ) : null}
    </span>
  );
}

function AskTopBar(props: { readonly locale: Locale; readonly stepIndex: number; readonly totalSteps: number; readonly multiSelect: boolean }): ReactElement | null {
  const showProgress = props.totalSteps > 1;
  if (!showProgress && !props.multiSelect) return null;
  return (
    <div className="flex min-w-0 shrink-0 items-center justify-between gap-2">
      {showProgress ? (
        <span className="inline-flex min-w-0 items-center gap-2 text-caption leading-tight font-semibold text-text-muted">
          <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-status-waiting-fg" />
          <span>{t(props.locale, "questions.ask_progress", { current: props.stepIndex + 1, total: props.totalSteps })}</span>
        </span>
      ) : <span aria-hidden="true" />}
      {props.multiSelect ? (
        <span className="shrink-0 text-caption leading-tight text-text-muted">{t(props.locale, "questions.ask_multi_hint")}</span>
      ) : null}
    </div>
  );
}

function hasSelectionInside(row: HTMLElement): boolean {
  const sel = row.ownerDocument.defaultView?.getSelection();
  if (sel === null || sel === undefined || sel.isCollapsed) return false;
  for (let i = 0; i < sel.rangeCount; i += 1) {
    if (sel.getRangeAt(i).intersectsNode(row)) return true;
  }
  return false;
}

function AskRegularOptionRow(props: {
  readonly locale: Locale; readonly questionId: QuestionId; readonly stepIndex: number; readonly optIndex: number;
  readonly option: AskUserOption; readonly multiSelect: boolean; readonly selected: boolean; readonly disabled: boolean; readonly onToggle: () => void;
}): ReactElement {
  const { locale, questionId, stepIndex, optIndex, option, multiSelect, selected, disabled } = props;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const inputId = `ask-option-input-${questionId}-${String(stepIndex)}-${String(optIndex)}`;
  const descId = `${inputId}-desc`;
  const description = option.description;
  const hasDescription = description !== undefined && description.length > 0;
  return (
    <div
      data-testid={`ask-option-${questionId}-${String(stepIndex)}-${String(optIndex)}`} data-selected={selected ? "true" : "false"}
      className={mergeClassNames("flex w-full min-w-0 items-start gap-2 rounded-xl border-0 px-3 py-1.5 text-agent leading-body", disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer", selected ? "bg-bg-selected text-text-primary" : "bg-transparent text-text-secondary hover:bg-bg-subtle")}
      onClick={(event) => {
        if (disabled) return;
        const target = event.target;
        if (target instanceof Element && target.closest("a, label, input") !== null) return;
        if (hasSelectionInside(event.currentTarget)) return;
        inputRef.current?.click();
        inputRef.current?.focus();
      }}
    >
      <label htmlFor={inputId} className={mergeClassNames("inline-flex shrink-0", disabled ? "cursor-not-allowed" : "cursor-pointer")}>
        <input ref={inputRef} id={inputId} type={multiSelect ? "checkbox" : "radio"} name={`ask-option-group-${questionId}-${String(stepIndex)}`} aria-describedby={hasDescription ? descId : undefined} className="sr-only" checked={selected} disabled={disabled} onChange={props.onToggle} />
        <OptionControlIndicator multiSelect={multiSelect} checked={selected} />
      </label>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <label htmlFor={inputId} className={mergeClassNames("flex min-w-0 flex-1 flex-wrap items-center gap-1.5", disabled ? "cursor-not-allowed" : "cursor-pointer")}>
          <AskOptionLabelRow locale={locale} option={option} />
        </label>
        {hasDescription ? (
          <AskOptionDescription id={descId} locale={locale} description={description} wrapOffsets={option.descriptionWrapOffsets} />
        ) : null}
      </span>
    </div>
  );
}

function AskOtherOptionRow(props: {
  readonly locale: Locale; readonly freeTextId: string; readonly multiSelect: boolean; readonly value: string;
  readonly disabled: boolean; readonly onFocusInput: (target: HTMLInputElement) => void; readonly onChange: (nextText: string) => void;
}): ReactElement {
  const { locale, freeTextId, multiSelect, value, disabled } = props;
  const hasFreeText = value.trim().length > 0;
  return (
    <label
      htmlFor={freeTextId} data-selected={hasFreeText ? "true" : "false"}
      className={mergeClassNames("flex w-full min-w-0 items-center gap-2 rounded-xl border-0 px-3 py-1.5 text-agent leading-body", disabled ? "cursor-not-allowed opacity-50" : "cursor-text", hasFreeText ? "bg-bg-selected text-text-primary" : "bg-transparent text-text-secondary hover:bg-bg-subtle")}
    >
      <OptionControlIndicator multiSelect={multiSelect} checked={hasFreeText} />
      <span className="shrink-0 text-agent text-text-secondary">{t(locale, "questions.ask_other_label")}</span>
      <input
        id={freeTextId} type="text" data-testid={freeTextId} value={value} disabled={disabled}
        placeholder={t(locale, "questions.ask_other_placeholder")} aria-label={t(locale, "questions.ask_other_input_aria")}
        className="min-w-0 flex-1 border-0 border-b border-solid border-border-subtle bg-transparent px-0 py-0.5 font-sans text-body leading-tight text-text-primary outline-none placeholder:text-text-muted focus:border-border-strong disabled:cursor-not-allowed"
        onFocus={(e) => { props.onFocusInput(e.currentTarget); }} onChange={(e) => { props.onChange(e.currentTarget.value); }}
      />
    </label>
  );
}

function AskQuestionHeader(props: { readonly locale: Locale; readonly stepIndex: number; readonly totalSteps: number; readonly item: AskUserQuestionItem }): ReactElement {
  return (
    <>
      <AskTopBar locale={props.locale} stepIndex={props.stepIndex} totalSteps={props.totalSteps} multiSelect={props.item.multiSelect} />
      <p className="m-0 min-w-0 shrink-0 text-agent leading-body font-semibold whitespace-pre-line wrap-anywhere text-text-primary">
        <AskPlainTextWithLinks locale={props.locale} text={props.item.question} wrapOffsets={props.item.questionWrapOffsets} />
      </p>
    </>
  );
}

function AskAnswerableOptionList(props: {
  readonly locale: Locale; readonly questionId: QuestionId; readonly stepIndex: number; readonly item: AskUserQuestionItem;
  readonly hideFreeText: boolean; readonly draft: AskItemDraft; readonly disabled: boolean;
  readonly onToggleOption: (label: string) => void; readonly onChangeFreeText: (nextText: string) => void;
}): ReactElement {
  const { locale, questionId, stepIndex, item, hideFreeText, draft, disabled } = props;
  const listRef = useRef<HTMLDivElement | null>(null);
  useKeepFocusedOptionVisibleOnResize(listRef, stepIndex);
  return (
    <div key={stepIndex} ref={listRef} className="flex max-h-(--size-code-pre-max-height) min-h-0 w-full min-w-0 flex-col gap-1 overflow-y-auto overscroll-y-contain">
      {item.options.map((opt, optIndex) => (
        <AskRegularOptionRow
          key={`${String(stepIndex)}-${String(optIndex)}-${opt.label}`} locale={locale} questionId={questionId}
          stepIndex={stepIndex} optIndex={optIndex} option={opt} multiSelect={item.multiSelect}
          selected={draft.selectedLabels.includes(opt.label)} disabled={disabled} onToggle={() => { props.onToggleOption(opt.label); }}
        />
      ))}
      {item.allowFreeText && !hideFreeText ? (
        <AskOtherOptionRow
          locale={locale} freeTextId={`ask-freetext-${questionId}-${String(stepIndex)}`}
          multiSelect={item.multiSelect} value={draft.freeText} disabled={disabled}
          onFocusInput={(el) => { ensureOptionRowVisible(listRef.current, el); }} onChange={props.onChangeFreeText}
        />
      ) : null}
    </div>
  );
}

function AskReadOnlyOptionList(props: { readonly locale: Locale; readonly stepIndex: number; readonly item: AskUserQuestionItem; readonly scrollable: boolean }): ReactElement | null {
  if (props.item.options.length === 0) return null;
  return (
    <ul className={mergeClassNames("m-0 flex w-full min-w-0 list-none flex-col gap-1 p-0", props.scrollable ? "max-h-(--size-code-pre-max-height) min-h-0 overflow-y-auto overscroll-y-contain" : undefined)}>
      {props.item.options.map((opt, optIndex) => (
        <li key={`${String(props.stepIndex)}-${String(optIndex)}-${opt.label}`} className="flex w-full min-w-0 items-start gap-2 rounded-xl px-3 py-1.5 text-agent leading-body text-text-secondary">
          <OptionControlIndicator multiSelect={props.item.multiSelect} checked={false} />
          <AskOptionBody locale={props.locale} option={opt} />
        </li>
      ))}
    </ul>
  );
}

function AskReadOnlySection(props: { readonly locale: Locale; readonly items: readonly AskUserQuestionItem[] }): ReactElement | null {
  const firstItem = props.items[0];
  if (firstItem === undefined) return null;
  if (props.items.length === 1) {
    return (
      <>
        <AskQuestionHeader locale={props.locale} stepIndex={0} totalSteps={1} item={firstItem} />
        <AskReadOnlyOptionList locale={props.locale} stepIndex={0} item={firstItem} scrollable />
      </>
    );
  }
  return (
    <div className="flex max-h-(--size-code-pre-max-height) min-h-0 w-full min-w-0 flex-col gap-3 overflow-y-auto overscroll-y-contain">
      {props.items.map((item, itemIndex) => (
        <div key={`${String(itemIndex)}-${item.question}`} className="flex w-full min-w-0 flex-col gap-1.5">
          <AskQuestionHeader locale={props.locale} stepIndex={itemIndex} totalSteps={props.items.length} item={item} />
          <AskReadOnlyOptionList locale={props.locale} stepIndex={itemIndex} item={item} scrollable={false} />
        </div>
      ))}
    </div>
  );
}

function AskNavigationFooter(props: {
  readonly locale: Locale; readonly questionId: QuestionId; readonly stepIndex: number; readonly isLastStep: boolean;
  readonly showTerminalButton: boolean; readonly isCurrentAnswered: boolean; readonly unansweredCount: number; readonly isSubmitting: boolean;
  readonly onOpenTerminal: () => void; readonly onPrev: () => void; readonly onNext: () => void; readonly onSubmit: () => void;
}): ReactElement {
  const { locale, questionId, stepIndex, isLastStep, isSubmitting } = props;
  const primaryDisabled = isLastStep ? isSubmitting || props.unansweredCount > 0 : isSubmitting || !props.isCurrentAnswered;
  const primaryLabel = isLastStep ? (isSubmitting ? t(locale, "questions.submitting") : t(locale, "questions.ask_submit_button")) : t(locale, "questions.ask_next_button");
  return (
    <div className="flex w-full min-w-0 shrink-0 flex-wrap items-center gap-2">
      {props.showTerminalButton ? (
        <DockSecondaryTerminalButton locale={locale} testId="ask-view-terminal-button" fullWidth={false} onOpenTerminal={props.onOpenTerminal} />
      ) : null}
      {stepIndex > 0 ? (
        <button type="button" data-testid={`question-prev-ask-${questionId}`} disabled={isSubmitting} onClick={props.onPrev} className="inline-flex min-h-10 shrink-0 cursor-pointer appearance-none items-center justify-center rounded-xl border-0 bg-transparent px-3 py-2 text-center font-sans text-caption leading-tight font-medium text-text-muted transition-colors hover:bg-bg-subtle hover:text-text-secondary disabled:cursor-not-allowed disabled:opacity-50">
          {t(locale, "questions.ask_prev_button")}
        </button>
      ) : null}
      <button type="button" data-testid={isLastStep ? `question-submit-ask-${questionId}` : `question-next-ask-${questionId}`} disabled={primaryDisabled} onClick={isLastStep ? props.onSubmit : props.onNext} className="inline-flex min-h-10 flex-1 cursor-pointer appearance-none items-center justify-center rounded-xl border-0 bg-text-primary px-3 py-2 text-center font-sans text-caption leading-tight font-semibold whitespace-nowrap text-text-on-accent transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50">
        {primaryLabel}
      </button>
    </div>
  );
}

export function AskUserDockPanel(props: AskUserDockPanelProps): ReactElement | null {
  const { locale, question, detail, isSubmitting } = props;
  const [localStore] = useState<AskDraftStore>(() => new AskDraftStore());
  const store = props.draftStore ?? localStore;
  const draftKey = askDraftKey(question.id, detail);
  const { stepIndex: rawStepIndex, drafts } = useSyncExternalStore((l) => store.subscribe(l), () => store.read(draftKey));
  const totalSteps = detail.items.length;
  const stepIndex = totalSteps > 0 ? Math.min(rawStepIndex, totalSteps - 1) : 0;
  const currentItem = detail.items[stepIndex];
  const isObserved = question.source === "observed";
  if (currentItem === undefined) return null;
  const currentDraft = drafts[stepIndex] ?? EMPTY_ASK_DRAFT;
  const goToStep = (next: number): void => { store.update(draftKey, (card) => ({ ...card, stepIndex: next })); };
  const updateItem = (change: (prev: AskItemDraft) => AskItemDraft): void => {
    store.update(draftKey, (card) => ({ ...card, drafts: { ...card.drafts, [stepIndex]: change(card.drafts[stepIndex] ?? EMPTY_ASK_DRAFT) } }));
  };

  return (
    <DockPanelShell
      locale={locale} dockTestId="ask-user-dock" panelTestId={`ask-user-dock-${question.id}`}
      answerable={question.answerableOnBoard} ariaLabel={t(locale, "questions.ask_region_aria")}
      isSubmitting={isSubmitting} quotes={props.quotes} onRemoveQuote={props.onRemoveQuote} gapClassName="gap-2"
      swapGuard={props.swapGuard}
    >
      {question.answerableOnBoard ? (
        <>
          <AskQuestionHeader locale={locale} stepIndex={stepIndex} totalSteps={totalSteps} item={currentItem} />
          <AskAnswerableOptionList
            locale={locale} questionId={question.id} stepIndex={stepIndex} item={currentItem}
            hideFreeText={isObserved} draft={currentDraft} disabled={isSubmitting}
            onToggleOption={(label) => { updateItem((prev) => toggleAskOptionInDraft(prev, label, currentItem.multiSelect)); }}
            onChangeFreeText={(nextText) => { updateItem((prev) => updateAskFreeTextInDraft(prev, nextText, currentItem.multiSelect)); }}
          />
          <AskNavigationFooter
            locale={locale} questionId={question.id} stepIndex={stepIndex} isLastStep={stepIndex >= totalSteps - 1}
            showTerminalButton={isObserved} isCurrentAnswered={isAskDraftAnswered(currentDraft)}
            unansweredCount={countUnansweredAskItems(detail.items, drafts)} isSubmitting={isSubmitting}
            onOpenTerminal={props.onOpenTerminal}
            onPrev={() => { goToStep(Math.max(0, stepIndex - 1)); }}
            onNext={() => { goToStep(Math.min(totalSteps - 1, stepIndex + 1)); }}
            onSubmit={() => { const payload = buildAskUserSubmitPayload(detail.items, drafts); if (payload !== null) props.onSubmitAnswer(question.id, payload); }}
          />
        </>
      ) : (
        <>
          <AskReadOnlySection locale={locale} items={detail.items} />
          <DockFallbackScreenPre locale={locale} fallbackScreen={question.observedFallbackScreen ?? null} />
          <DockManualTerminalNotice
            locale={locale}
            questionId={question.id}
            buttonTestId="ask-view-terminal-button"
            noticeText={t(locale, "questions.ask_manual_notice")}
            onOpenTerminal={props.onOpenTerminal}
          />
        </>
      )}
    </DockPanelShell>
  );
}
