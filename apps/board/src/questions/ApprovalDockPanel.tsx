import type {
  ApprovalQuestionDetail,
  ObservedApprovalReadOnlyReason,
  PendingQuestion,
  PermissionSuggestionOption,
  QuestionId,
  SubmitQuestionAnswerPayload,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { ReactElement } from "react";
import type { SafeJsxChildren } from "../agents/shell/ShellDrawer.tsx";
import type { ComposerQuote } from "../conversation/composer/composer-quote-format.ts";
import { ComposerQuoteStrip } from "../conversation/composer/ComposerQuoteStrip.tsx";
import { mergeClassNames } from "../shared/shell/class-names.ts";
import { sanitizeTerminalScreenText } from "../terminals/screen/terminal-sanitizer.ts";
import {
  resolveApprovalExplanation,
  resolveApprovalManualNoticeText,
  resolveObservedReadOnlyReason,
} from "./approval-readonly-reason.ts";

export interface ApprovalDockPanelProps {
  readonly locale: Locale;
  readonly question: PendingQuestion;
  readonly detail: ApprovalQuestionDetail;
  readonly isSubmitting: boolean;
  readonly quotes: readonly ComposerQuote[];
  readonly onRemoveQuote: (index: number) => void;
  readonly onSubmitAnswer: (questionId: QuestionId, answer: SubmitQuestionAnswerPayload) => void;
  readonly onOpenTerminal: () => void;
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
        "inline-flex min-h-9 cursor-pointer appearance-none items-center justify-center gap-1.5 rounded-xl border border-solid border-border-subtle bg-bg-raised px-3 py-1.5 font-sans text-caption leading-tight font-medium whitespace-nowrap text-text-primary transition-colors hover:border-border-strong hover:bg-bg-raised-hover",
        props.fullWidth === false ? "min-h-10 shrink-0 py-2" : "w-full",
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
  readonly gapClassName?: "gap-1.5" | "gap-2" | "gap-3";
  readonly children: SafeJsxChildren;
}): ReactElement {
  return (
    <div className="message-composer" data-testid={props.dockTestId}>
      <div className="mx-auto flex w-full max-w-(--size-desktop-content-max) min-h-0 min-w-0 flex-col gap-1.5">
        <ComposerQuoteStrip locale={props.locale} quotes={props.quotes} disabled={props.isSubmitting} onRemoveQuote={props.onRemoveQuote} />
        <section
          className={mergeClassNames(
            "flex min-h-0 w-full min-w-0 flex-col rounded-composer border border-solid border-border-subtle bg-bg-surface px-4 py-3 shadow-card",
            props.gapClassName ?? "gap-3",
          )}
          data-testid={props.panelTestId}
          data-answerable={props.answerable ? "true" : "false"}
          role="region"
          aria-label={props.ariaLabel}
        >
          {props.children}
        </section>
      </div>
    </div>
  );
}

function formatSuggestionScope(
  locale: Locale,
  option: PermissionSuggestionOption,
  isWorkerRole: boolean,
): LocalizedText {
  if (isWorkerRole || option.destination === "session") {
    return t(locale, "questions.approval_scope_session");
  }
  return t(locale, "questions.approval_scope_local");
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
        className={mergeClassNames(
          "m-0 min-w-0 flex-1 wrap-anywhere text-text-primary",
          compact === true ? "text-caption leading-compact" : "text-agent leading-body",
        )}
      >
        {explanation}
      </p>
    </div>
  );
}

function ApprovalCommandBlocks(props: {
  readonly locale: Locale;
  readonly question: PendingQuestion;
  readonly detail: ApprovalQuestionDetail;
}): ReactElement | null {
  const { locale, question, detail } = props;
  const hasCommand = detail.command !== null;
  const showInputPreview = detail.inputPreview !== null && detail.inputPreview !== detail.command;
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
        <pre className={CODE_PRE_CLASS} data-testid={hasCommand ? "question-input-preview" : "question-command-text"}>
          {t(locale, "questions.raw_text", { text: detail.inputPreview ?? "" })}
        </pre>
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
  readonly detail: ApprovalQuestionDetail;
  readonly isSubmitting: boolean;
  readonly onSubmit: (answer: SubmitQuestionAnswerPayload) => void;
  readonly onOpenTerminal: () => void;
}): ReactElement {
  const { locale, question, detail, isSubmitting, onSubmit } = props;
  return (
    <div className="flex w-full min-w-0 shrink-0 flex-col gap-2">
      <button
        type="button" data-testid={`question-allow-once-${question.id}`} disabled={isSubmitting}
        onClick={() => { onSubmit({ kind: "approval", decision: "allow" }); }}
        className="inline-flex min-h-10 w-full cursor-pointer appearance-none items-center justify-center gap-1.5 rounded-xl border-0 bg-text-primary px-3 py-2 text-center font-sans text-caption leading-tight font-semibold text-text-on-accent transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <AllowCheckGlyph />
        <span>{t(locale, "questions.approval_allow_once")}</span>
      </button>
      {detail.suggestions.map((opt) => (
        <button
          key={opt.index} type="button" data-testid={`question-allow-suggestion-${question.id}-${String(opt.index)}`} disabled={isSubmitting}
          onClick={() => { onSubmit({ kind: "approval", decision: "allow", selectedSuggestionIndexes: [opt.index] }); }}
          className="inline-flex min-h-10 w-full cursor-pointer appearance-none items-center justify-center rounded-xl border border-solid border-border-subtle bg-bg-raised px-3 py-2 text-center font-sans text-caption leading-body font-medium wrap-anywhere text-text-secondary transition-colors hover:border-border-strong hover:bg-bg-raised-hover disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t(locale, "questions.approval_allow_suggestion", { label: opt.label, scope: formatSuggestionScope(locale, opt, question.isWorkerRole) })}
        </button>
      ))}
      <button
        type="button" data-testid={`question-deny-${question.id}`} disabled={isSubmitting}
        onClick={() => { onSubmit({ kind: "approval", decision: "deny" }); }}
        className="inline-flex min-h-9 w-full cursor-pointer appearance-none items-center justify-center rounded-xl border-0 bg-bg-subtle px-3 py-1.5 text-center font-sans text-caption leading-tight font-medium text-text-muted transition-colors hover:bg-bg-raised hover:text-text-secondary disabled:cursor-not-allowed disabled:opacity-50"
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
  return (
    <DockPanelShell
      locale={locale} dockTestId="approval-dock" panelTestId={`approval-dock-${question.id}`}
      answerable={question.answerableOnBoard} ariaLabel={t(locale, "questions.approval_region_aria")}
      isSubmitting={isSubmitting} quotes={props.quotes} onRemoveQuote={props.onRemoveQuote}
      gapClassName={question.answerableOnBoard ? "gap-3" : "gap-1.5"}
    >
      <ApprovalPromptHeader locale={locale} detail={detail} readOnlyReason={readOnlyReason} compact={!question.answerableOnBoard} />
      <ApprovalCommandBlocks locale={locale} question={question} detail={detail} />
      {question.answerableOnBoard ? (
        <ApprovalActionStack
          locale={locale} question={question} detail={detail} isSubmitting={isSubmitting}
          onSubmit={(answer) => { props.onSubmitAnswer(question.id, answer); }} onOpenTerminal={props.onOpenTerminal}
        />
      ) : (
        <ApprovalManualControls locale={locale} question={question} detail={detail} readOnlyReason={readOnlyReason} onOpenTerminal={props.onOpenTerminal} />
      )}
    </DockPanelShell>
  );
}
