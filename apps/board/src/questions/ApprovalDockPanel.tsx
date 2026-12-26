import type {
  ApprovalQuestionDetail,
  ObservedApprovalReadOnlyReason,
  PendingQuestion,
  QuestionId,
  SubmitQuestionAnswerPayload,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { ReactElement, RefObject } from "react";
import type { SafeJsxChildren } from "../agents/shell/ShellDrawer.tsx";
import type { ComposerQuote } from "../conversation/composer/composer-quote-format.ts";
import { ComposerQuoteStrip } from "../conversation/composer/ComposerQuoteStrip.tsx";
import { mergeClassNames } from "../shared/shell/class-names.ts";
import { sanitizeTerminalScreenText } from "../terminals/screen/terminal-sanitizer.ts";
import { ApprovalFieldsBox } from "./ApprovalFieldsBox.tsx";
import { ApprovalScreenBox } from "./ApprovalScreenBox.tsx";
import {
  ALLOW_ONCE_BUTTON_CLASS,
  ALLOW_SUGGESTION_BUTTON_CLASS,
  useApprovalClippedNoticeKey,
} from "./approval-body-visibility.ts";
import {
  formatSuggestionScope,
  isScreenRecognizedApprovalCard,
  resolveApprovalExplanation,
  resolveApprovalManualNoticeText,
  resolveObservedReadOnlyReason,
} from "./approval-readonly-reason.ts";
import type { DockCardSwapGuardHandlers } from "./dock-card-swap-guard.ts";

export interface ApprovalDockPanelProps {
  readonly locale: Locale;
  readonly question: PendingQuestion;
  readonly detail: ApprovalQuestionDetail;
  readonly isSubmitting: boolean;
  readonly quotes: readonly ComposerQuote[];
  readonly onRemoveQuote: (index: number) => void;
  readonly onSubmitAnswer: (questionId: QuestionId, answer: SubmitQuestionAnswerPayload) => void;
  readonly onOpenTerminal: () => void;
  readonly swapGuard?: DockCardSwapGuardHandlers | undefined;
}

const CODE_PRE_CLASS =
  "m-0 max-h-(--size-code-pre-max-height) min-h-0 w-full max-w-full min-w-0 overflow-x-auto overflow-y-auto rounded-lg border border-solid border-border-subtle bg-terminal-bg px-3 py-2 font-mono text-caption leading-body whitespace-pre text-terminal-fg";

function TerminalGlyph(): ReactElement {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className="shrink-0" aria-hidden="true">
      <rect x="2" y="4" width="20" height="16" rx="3" />
      <polyline points="6 10 10 13 6 16" />
      <line x1="12" y1="16" x2="17" y2="16" />
    </svg>
  );
}

export function DockSecondaryTerminalButton(props: {
  readonly locale: Locale;
  readonly testId: string;
  readonly fullWidth?: boolean;
  readonly onOpenTerminal: () => void;
}): ReactElement {
  return (
    <button
      type="button" data-testid={props.testId} onClick={props.onOpenTerminal}
      className={mergeClassNames(
        "inline-flex min-h-11 cursor-pointer appearance-none items-center justify-center gap-1.5 rounded-xl border border-solid border-border-subtle bg-bg-raised px-3 py-1.5 font-sans text-caption leading-tight font-medium whitespace-nowrap text-text-primary transition-colors hover:border-border-strong hover:bg-bg-raised-hover lg:min-h-9",
        props.fullWidth === false ? "shrink-0 py-2 lg:min-h-10" : "w-full",
      )}
    >
      <TerminalGlyph />
      <span>{t(props.locale, "conversation.view_terminal_screen")}</span>
    </button>
  );
}

export function DockFallbackScreenPre(props: {
  readonly locale: Locale;
  readonly fallbackScreen: string | null;
}): ReactElement | null {
  if (props.fallbackScreen === null) return null;
  return (
    <pre className={CODE_PRE_CLASS} data-testid="question-fallback-screen">
      {t(props.locale, "questions.raw_text", { text: sanitizeTerminalScreenText(props.fallbackScreen) })}
    </pre>
  );
}

export function DockManualTerminalNotice(props: {
  readonly locale: Locale;
  readonly questionId: QuestionId;
  readonly buttonTestId: string;
  readonly noticeText?: LocalizedText | null;
  readonly onOpenTerminal: () => void;
}): ReactElement {
  const { locale, questionId, buttonTestId, onOpenTerminal } = props;
  const notice = props.noticeText === undefined ? t(locale, "questions.approval_manual_notice") : props.noticeText;
  return (
    <div className="flex w-full min-w-0 shrink-0 flex-col gap-2">
      {notice !== null ? (
        <p className="m-0 text-caption leading-compact wrap-anywhere text-text-secondary" data-testid={`question-observed-notice-${questionId}`} role="status">
          {notice}
        </p>
      ) : null}
      <DockSecondaryTerminalButton locale={locale} testId={buttonTestId} onOpenTerminal={onOpenTerminal} />
    </div>
  );
}

export function DockPanelShell(props: {
  readonly locale: Locale;
  readonly dockTestId: string;
  readonly panelTestId: string;
  readonly answerable: boolean;
  readonly ariaLabel: LocalizedText;
  readonly isSubmitting: boolean;
  readonly quotes: readonly ComposerQuote[];
  readonly onRemoveQuote: (index: number) => void;
  readonly dockRef?: RefObject<HTMLDivElement | null> | undefined;
  readonly gapClassName?: "gap-1.5" | "gap-2" | "gap-3";
  readonly swapGuard?: DockCardSwapGuardHandlers | undefined;
  readonly children: SafeJsxChildren;
}): ReactElement {
  const {
    locale,
    dockTestId,
    panelTestId,
    answerable,
    ariaLabel,
    isSubmitting,
    quotes,
    onRemoveQuote,
    dockRef,
    gapClassName,
    swapGuard,
    children,
  } = props;
  return (
    <div ref={dockRef} className="message-composer" data-testid={dockTestId}>
      <div className="mx-auto flex w-full max-w-(--size-desktop-content-max) min-h-0 min-w-0 flex-col gap-1.5">
        <ComposerQuoteStrip locale={locale} quotes={quotes} disabled={isSubmitting} onRemoveQuote={onRemoveQuote} />
        <section
          className={mergeClassNames(
            "flex min-h-0 w-full min-w-0 flex-col rounded-composer border border-solid border-border-subtle bg-bg-surface px-4 py-3 shadow-card",
            gapClassName ?? "gap-3",
          )}
          data-testid={panelTestId}
          data-answerable={answerable ? "true" : "false"}
          role="region"
          aria-label={ariaLabel}
          onPointerDownCapture={swapGuard?.onPointerDownCapture}
          onPointerCancelCapture={swapGuard?.onPointerCancelCapture}
          onKeyDownCapture={swapGuard?.onKeyDownCapture}
          onClickCapture={swapGuard?.onClickCapture}
        >
          {children}
        </section>
      </div>
    </div>
  );
}

function ApprovalPromptHeader(props: {
  readonly locale: Locale;
  readonly detail: ApprovalQuestionDetail;
  readonly readOnlyReason: ObservedApprovalReadOnlyReason | null;
  readonly compact?: boolean;
}): ReactElement {
  const { locale, detail, readOnlyReason, compact } = props;
  const explanation = resolveApprovalExplanation(locale, detail, readOnlyReason);

  return (
    <div className="flex min-w-0 shrink-0 items-start gap-2">
      <span
        aria-hidden="true"
        className={mergeClassNames("size-2 shrink-0 rounded-full bg-status-waiting-fg", compact === true ? "mt-1" : "mt-1.5")}
      />
      <p
        data-testid="approval-explanation"
        className={mergeClassNames(
          "m-0 min-w-0 flex-1 overflow-y-auto wrap-anywhere text-text-primary",
          compact === true
            ? "max-h-(--size-approval-explanation-compact-max-height) text-caption leading-compact"
            : "max-h-(--size-approval-explanation-max-height) text-agent leading-body",
        )}
      >
        {explanation}
      </p>
    </div>
  );
}

function ApprovalInputPreviewBlock(props: {
  readonly locale: Locale;
  readonly source: PendingQuestion["source"];
  readonly rawText: string;
  readonly testId: "question-command-text" | "question-input-preview";
}): ReactElement {
  const { locale, source, rawText, testId } = props;
  if (source === "observed") {
    return (
      <pre className={CODE_PRE_CLASS} data-testid={testId}>
        {t(locale, "questions.raw_text", { text: rawText })}
      </pre>
    );
  }
  return <ApprovalFieldsBox locale={locale} rawText={rawText} testId={testId} />;
}

function ApprovalCommandBlocks(props: {
  readonly locale: Locale;
  readonly question: PendingQuestion;
  readonly detail: ApprovalQuestionDetail;
}): ReactElement | null {
  const { locale, question, detail } = props;
  if (isScreenRecognizedApprovalCard(question, detail) && detail.command !== null) {
    return <ApprovalScreenBox locale={locale} commandText={detail.command} />;
  }
  const hasCommand = detail.command !== null;
  // On a card whose screen was not read, the preview is already the sentence at the top.
  const showInputPreview = detail.inputPreview !== null && detail.inputPreview !== detail.command && resolveObservedReadOnlyReason(question, detail) === null;
  const fallbackScreen = !question.answerableOnBoard ? (question.observedFallbackScreen ?? null) : null;
  if (!hasCommand && !showInputPreview && fallbackScreen === null) return null;

  return (
    <div className="flex min-h-0 w-full min-w-0 flex-col gap-2 overflow-y-auto">
      {detail.command !== null ? (
        <pre className={CODE_PRE_CLASS} data-testid="question-command-text">
          {t(locale, "questions.raw_text", { text: detail.command })}
        </pre>
      ) : null}
      {showInputPreview ? (
        <ApprovalInputPreviewBlock
          locale={locale}
          source={question.source}
          rawText={detail.inputPreview ?? ""}
          testId={hasCommand ? "question-input-preview" : "question-command-text"}
        />
      ) : null}
      <DockFallbackScreenPre locale={locale} fallbackScreen={fallbackScreen} />
    </div>
  );
}

function AllowCheckGlyph(): ReactElement {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" className="shrink-0" aria-hidden="true">
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}

function ApprovalActionStack(props: {
  readonly locale: Locale;
  readonly question: PendingQuestion;
  readonly allowOnceLabel: LocalizedText;
  readonly suggestionEntries: readonly { readonly index: number; readonly label: LocalizedText }[];
  readonly clippedNoticeText: LocalizedText | null;
  readonly isSubmitting: boolean;
  readonly onSubmit: (answer: SubmitQuestionAnswerPayload) => void;
  readonly onOpenTerminal: () => void;
}): ReactElement {
  const { locale, question, allowOnceLabel, suggestionEntries, clippedNoticeText, isSubmitting, onSubmit } = props;
  return (
    <div className="flex w-full min-w-0 shrink-0 flex-col gap-2">
      {clippedNoticeText !== null ? (
        <p
          className="m-0 text-caption leading-compact wrap-anywhere text-text-secondary"
          data-testid="approval-clipped-notice"
          role="status"
        >
          {clippedNoticeText}
        </p>
      ) : (
        <>
          <button
            type="button" data-testid={`question-allow-once-${question.id}`} disabled={isSubmitting}
            onClick={() => { onSubmit({ kind: "approval", decision: "allow" }); }}
            className={ALLOW_ONCE_BUTTON_CLASS}
          >
            <AllowCheckGlyph />
            <span>{allowOnceLabel}</span>
          </button>
          {suggestionEntries.map((opt) => (
            <button
              key={opt.index} type="button" data-testid={`question-allow-suggestion-${question.id}-${String(opt.index)}`} disabled={isSubmitting}
              onClick={() => { onSubmit({ kind: "approval", decision: "allow", selectedSuggestionIndexes: [opt.index] }); }}
              className={ALLOW_SUGGESTION_BUTTON_CLASS}
            >
              {opt.label}
            </button>
          ))}
        </>
      )}
      <button
        type="button" data-testid={`question-deny-${question.id}`} disabled={isSubmitting}
        onClick={() => { onSubmit({ kind: "approval", decision: "deny" }); }}
        className="inline-flex min-h-11 w-full cursor-pointer appearance-none items-center justify-center rounded-xl border-0 bg-bg-subtle px-3 py-1.5 text-center font-sans text-caption leading-tight font-medium text-text-muted transition-colors hover:bg-bg-raised hover:text-text-secondary disabled:cursor-not-allowed disabled:opacity-50 lg:min-h-9"
      >
        {t(locale, "questions.approval_deny_button")}
      </button>
      {question.source === "observed" ? (
        <DockSecondaryTerminalButton locale={locale} testId="approval-view-terminal-button" onOpenTerminal={props.onOpenTerminal} />
      ) : null}
    </div>
  );
}

function ApprovalManualControls(props: {
  readonly locale: Locale;
  readonly question: PendingQuestion;
  readonly detail: ApprovalQuestionDetail;
  readonly readOnlyReason: ObservedApprovalReadOnlyReason | null;
  readonly onOpenTerminal: () => void;
}): ReactElement {
  const { locale, question, detail, readOnlyReason, onOpenTerminal } = props;
  const noticeText = resolveApprovalManualNoticeText(locale, detail, readOnlyReason);
  return (
    <div className="flex w-full min-w-0 shrink-0 flex-col gap-2">
      {detail.suggestions.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-caption font-medium text-text-muted">{t(locale, "questions.observed_options_readonly_label")}</span>
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {detail.suggestions.map((opt) => (
              <li key={opt.index} className="rounded-lg border border-solid border-border-subtle bg-bg-subtle px-3 py-1.5 text-caption leading-body wrap-anywhere text-text-secondary">
                {t(locale, "questions.approval_readonly_suggestion", { label: opt.label, scope: formatSuggestionScope(locale, opt, question.isWorkerRole) })}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <DockManualTerminalNotice
        locale={locale}
        questionId={question.id}
        buttonTestId="approval-view-terminal-button"
        {...(noticeText !== undefined ? { noticeText } : {})}
        onOpenTerminal={onOpenTerminal}
      />
    </div>
  );
}

export function ApprovalDockPanel(props: ApprovalDockPanelProps): ReactElement {
  const { locale, question, detail, isSubmitting } = props;
  const readOnlyReason = resolveObservedReadOnlyReason(question, detail);
  const allowOnceLabel = t(locale, "questions.approval_allow_once");
  const suggestionEntries = detail.suggestions.map((opt) => ({
    index: opt.index,
    label: t(locale, "questions.approval_allow_suggestion", {
      label: opt.label,
      scope: formatSuggestionScope(locale, opt, question.isWorkerRole),
    }),
  }));
  const suggestionLabelsJoined = suggestionEntries.map((entry) => entry.label).join("\u0001");
  const contentFingerprint = [
    locale,
    question.source,
    question.provider,
    String(question.isWorkerRole),
    detail.toolName,
    detail.summary ?? "",
    detail.command ?? "",
    detail.inputPreview ?? "",
    String(props.quotes.length),
  ].join("\u0000");

  const hasExpectedBody =
    detail.command !== null || (detail.inputPreview !== null && readOnlyReason === null);

  const { dockRef, clippedNoticeKey } = useApprovalClippedNoticeKey({
    answerable: question.answerableOnBoard,
    hasExpectedBody,
    questionId: question.id,
    allowOnceLabel,
    hasSuggestions: suggestionEntries.length > 0,
    suggestionLabelsJoined,
    contentFingerprint,
  });

  return (
    <DockPanelShell
      locale={locale} dockTestId="approval-dock" panelTestId={`approval-dock-${question.id}`}
      answerable={question.answerableOnBoard} ariaLabel={t(locale, "questions.approval_region_aria")}
      isSubmitting={isSubmitting} quotes={props.quotes} onRemoveQuote={props.onRemoveQuote}
      dockRef={dockRef} gapClassName={question.answerableOnBoard ? "gap-3" : "gap-1.5"} swapGuard={props.swapGuard}
    >
      <ApprovalPromptHeader locale={locale} detail={detail} readOnlyReason={readOnlyReason} compact={!question.answerableOnBoard} />
      <ApprovalCommandBlocks locale={locale} question={question} detail={detail} />
      {question.answerableOnBoard ? (
        <ApprovalActionStack
          locale={locale} question={question}
          allowOnceLabel={allowOnceLabel} suggestionEntries={suggestionEntries}
          clippedNoticeText={clippedNoticeKey !== null ? t(locale, clippedNoticeKey) : null}
          isSubmitting={isSubmitting}
          onSubmit={(answer) => { props.onSubmitAnswer(question.id, answer); }} onOpenTerminal={props.onOpenTerminal}
        />
      ) : (
        <ApprovalManualControls locale={locale} question={question} detail={detail} readOnlyReason={readOnlyReason} onOpenTerminal={props.onOpenTerminal} />
      )}
    </DockPanelShell>
  );
}
