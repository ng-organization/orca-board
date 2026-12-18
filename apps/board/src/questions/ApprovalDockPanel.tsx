import type {
  ApprovalQuestionDetail,
  PendingQuestion,
  PermissionSuggestionOption,
  QuestionId,
  SubmitQuestionAnswerPayload,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { ReactElement } from "react";
import type { ComposerQuote } from "../conversation/composer/composer-quote-format.ts";
import { ComposerQuoteStrip } from "../conversation/composer/ComposerQuoteStrip.tsx";
import { sanitizeTerminalScreenText } from "../terminals/screen/terminal-sanitizer.ts";

export interface ApprovalDockPanelProps {
  readonly locale: Locale;
  readonly question: PendingQuestion;
  readonly detail: ApprovalQuestionDetail;
  readonly isSubmitting: boolean;
  readonly quotes: readonly ComposerQuote[];
  readonly onRemoveQuote: (index: number) => void;
  readonly onSubmitAnswer: (
    questionId: QuestionId,
    answer: SubmitQuestionAnswerPayload,
  ) => void;
  readonly onOpenTerminal: () => void;
}

const CODE_PRE_CLASS =
  "m-0 max-h-(--size-code-pre-max-height) w-full max-w-full min-w-0 overflow-x-auto overflow-y-auto rounded-lg border border-solid border-border-subtle bg-terminal-bg px-3 py-2 font-mono text-caption leading-body whitespace-pre text-terminal-fg";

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
}): ReactElement {
  const { locale, detail } = props;
  const trimmedSummary = detail.summary?.trim() ?? "";
  const explanation =
    trimmedSummary.length > 0
      ? t(locale, "questions.raw_text", { text: trimmedSummary })
      : t(locale, "questions.approval_default_prompt", { toolName: detail.toolName });

  return (
    <div className="flex min-w-0 items-start gap-2">
      <span
        aria-hidden="true"
        className="mt-1.5 size-2 shrink-0 rounded-full bg-status-waiting-fg"
      />
      <p className="m-0 min-w-0 flex-1 text-agent leading-body wrap-anywhere text-text-primary">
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
  const showInputPreview =
    detail.inputPreview !== null && detail.inputPreview !== detail.command;
  const fallbackScreen = !question.answerableOnBoard
    ? (question.observedFallbackScreen ?? null)
    : null;

  if (!hasCommand && !showInputPreview && fallbackScreen === null) {
    return null;
  }

  return (
    <div className="flex w-full min-w-0 flex-col gap-2">
      {detail.command !== null ? (
        <pre className={CODE_PRE_CLASS} data-testid="question-command-text">
          {t(locale, "questions.raw_text", { text: detail.command })}
        </pre>
      ) : null}
      {showInputPreview ? (
        <pre
          className={CODE_PRE_CLASS}
          data-testid={hasCommand ? "question-input-preview" : "question-command-text"}
        >
          {t(locale, "questions.raw_text", { text: detail.inputPreview ?? "" })}
        </pre>
      ) : null}
      {fallbackScreen !== null ? (
        <pre className={CODE_PRE_CLASS} data-testid="question-fallback-screen">
          {t(locale, "questions.raw_text", { text: sanitizeTerminalScreenText(fallbackScreen) })}
        </pre>
      ) : null}
    </div>
  );
}

function AllowCheckGlyph(): ReactElement {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="shrink-0"
      aria-hidden="true"
    >
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}

function TerminalGlyph(): ReactElement {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="shrink-0"
      aria-hidden="true"
    >
      <rect x="2" y="4" width="20" height="16" rx="3" />
      <polyline points="6 10 10 13 6 16" />
      <line x1="12" y1="16" x2="17" y2="16" />
    </svg>
  );
}

function ApprovalActionStack(props: {
  readonly locale: Locale;
  readonly question: PendingQuestion;
  readonly detail: ApprovalQuestionDetail;
  readonly isSubmitting: boolean;
  readonly onSubmit: (answer: SubmitQuestionAnswerPayload) => void;
}): ReactElement {
  const { locale, question, detail, isSubmitting, onSubmit } = props;

  return (
    <div className="flex w-full min-w-0 flex-col gap-2">
      <button
        type="button"
        data-testid={`question-allow-once-${question.id}`}
        disabled={isSubmitting}
        onClick={() => { onSubmit({ kind: "approval", decision: "allow" }); }}
        className="inline-flex min-h-10 w-full cursor-pointer appearance-none items-center justify-center gap-1.5 rounded-xl border-0 bg-text-primary px-3 py-2 text-center font-sans text-caption leading-tight font-semibold text-text-on-accent transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <AllowCheckGlyph />
        <span>{t(locale, "questions.approval_allow_once")}</span>
      </button>
      {detail.suggestions.map((opt) => (
        <button
          key={opt.index}
          type="button"
          data-testid={`question-allow-suggestion-${question.id}-${String(opt.index)}`}
          disabled={isSubmitting}
          onClick={() => {
            onSubmit({
              kind: "approval",
              decision: "allow",
              selectedSuggestionIndexes: [opt.index],
            });
          }}
          className="inline-flex min-h-10 w-full cursor-pointer appearance-none items-center justify-center rounded-xl border border-solid border-border-subtle bg-bg-raised px-3 py-2 text-center font-sans text-caption leading-body font-medium wrap-anywhere text-text-secondary transition-colors hover:border-border-strong hover:bg-bg-raised-hover disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t(locale, "questions.approval_allow_suggestion", {
            label: opt.label,
            scope: formatSuggestionScope(locale, opt, question.isWorkerRole),
          })}
        </button>
      ))}
      <button
        type="button"
        data-testid={`question-deny-${question.id}`}
        disabled={isSubmitting}
        onClick={() => { onSubmit({ kind: "approval", decision: "deny" }); }}
        className="inline-flex min-h-9 w-full cursor-pointer appearance-none items-center justify-center rounded-xl border-0 bg-bg-subtle px-3 py-1.5 text-center font-sans text-caption leading-tight font-medium text-text-muted transition-colors hover:bg-bg-raised hover:text-text-secondary disabled:cursor-not-allowed disabled:opacity-50"
      >
        {t(locale, "questions.approval_deny_button")}
      </button>
    </div>
  );
}

function ApprovalManualControls(props: {
  readonly locale: Locale;
  readonly question: PendingQuestion;
  readonly detail: ApprovalQuestionDetail;
  readonly onOpenTerminal: () => void;
}): ReactElement {
  const { locale, question, detail, onOpenTerminal } = props;

  return (
    <div className="flex w-full min-w-0 flex-col gap-2">
      {detail.suggestions.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-caption font-medium text-text-muted">
            {t(locale, "questions.observed_options_readonly_label")}
          </span>
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {detail.suggestions.map((opt) => (
              <li
                key={opt.index}
                className="rounded-lg border border-solid border-border-subtle bg-bg-subtle px-3 py-1.5 text-caption leading-body wrap-anywhere text-text-secondary"
              >
                {t(locale, "questions.approval_readonly_suggestion", {
                  label: opt.label,
                  scope: formatSuggestionScope(locale, opt, question.isWorkerRole),
                })}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <p
        className="m-0 text-caption leading-body wrap-anywhere text-text-secondary"
        data-testid={`question-observed-notice-${question.id}`}
        role="status"
      >
        {t(locale, "questions.approval_manual_notice")}
      </p>
      <button
        type="button"
        data-testid="approval-view-terminal-button"
        onClick={onOpenTerminal}
        className="inline-flex min-h-9 w-full cursor-pointer appearance-none items-center justify-center gap-1.5 rounded-xl border border-solid border-border-subtle bg-bg-raised px-3 py-1.5 font-sans text-caption leading-tight font-medium whitespace-nowrap text-text-primary transition-colors hover:border-border-strong hover:bg-bg-raised-hover"
      >
        <TerminalGlyph />
        <span>{t(locale, "conversation.view_terminal_screen")}</span>
      </button>
    </div>
  );
}

export function ApprovalDockPanel(props: ApprovalDockPanelProps): ReactElement {
  const { locale, question, detail, isSubmitting } = props;

  return (
    <div className="message-composer" data-testid="approval-dock">
      <div className="mx-auto flex w-full max-w-(--size-desktop-content-max) min-w-0 flex-col gap-1.5">
        <ComposerQuoteStrip
          locale={locale}
          quotes={props.quotes}
          disabled={isSubmitting}
          onRemoveQuote={props.onRemoveQuote}
        />
        <section
          className="flex w-full min-w-0 flex-col gap-3 rounded-composer border border-solid border-border-subtle bg-bg-surface px-4 py-3 shadow-card"
          data-testid={`approval-dock-${question.id}`}
          data-answerable={question.answerableOnBoard ? "true" : "false"}
          role="region"
          aria-label={t(locale, "questions.approval_region_aria")}
        >
          <ApprovalPromptHeader locale={locale} detail={detail} />
          <ApprovalCommandBlocks locale={locale} question={question} detail={detail} />
          {question.answerableOnBoard ? (
            <ApprovalActionStack
              locale={locale}
              question={question}
              detail={detail}
              isSubmitting={isSubmitting}
              onSubmit={(answer) => { props.onSubmitAnswer(question.id, answer); }}
            />
          ) : (
            <ApprovalManualControls
              locale={locale}
              question={question}
              detail={detail}
              onOpenTerminal={props.onOpenTerminal}
            />
          )}
        </section>
      </div>
    </div>
  );
}
