import type {
  LoginQuestionDetail,
  PendingQuestion,
  QuestionId,
  QuestionKind,
  SubmitQuestionAnswerPayload,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { formatStatusDuration } from "../shared/store/duration.ts";
import { formatAgentNameParts, formatProviderLabel } from "../agents/state/labels.ts";
import { sanitizeTerminalScreenText } from "../terminals/screen/terminal-sanitizer.ts";
import { ApprovalQuestionBody } from "./ApprovalQuestionBody.tsx";
import { AskUserQuestionBody } from "./AskUserQuestionBody.tsx";

export interface QuestionCardProps {
  readonly locale: Locale;
  readonly question: PendingQuestion;
  readonly referenceNowMs: number;
  readonly isSubmitting: boolean;
  readonly onSubmitAnswer: (
    questionId: QuestionId,
    answer: SubmitQuestionAnswerPayload,
  ) => void;
}

function formatQuestionKindLabel(locale: Locale, kind: QuestionKind): LocalizedText {
  switch (kind) {
    case "approval":
      return t(locale, "questions.kind_approval");
    case "ask_user":
      return t(locale, "questions.kind_ask_user");
    case "login":
      return t(locale, "questions.kind_login");
  }
}

function LoginQuestionBody(props: {
  readonly locale: Locale;
  readonly question: PendingQuestion;
  readonly detail: LoginQuestionDetail;
}): ReactElement {
  const { locale, question, detail } = props;
  const machine = question.machineLabel ?? question.machineCode;
  const notice =
    detail.scope === "machine"
      ? t(locale, "questions.login_machine_notice", { machine })
      : t(locale, "questions.login_agent_notice", { machine });

  return (
    <div className="question-login-notice" data-testid={`question-login-notice-${question.id}`} role="status">
      <p className="question-login-text">{notice}</p>
      {detail.reason !== null ? (
        <p className="question-login-reason">{t(locale, "questions.raw_text", { text: detail.reason })}</p>
      ) : null}
    </div>
  );
}

function QuestionStatusMark(props: { readonly isDanger: boolean }): ReactElement {
  return (
    <svg
      className={`question-status-icon${props.isDanger ? " question-status-icon--danger" : ""}`}
      viewBox="0 0 12 12"
      aria-hidden="true"
    >
      {props.isDanger ? (
        <path
          d="M6 1.2L11.2 10.4H0.8L6 1.2ZM5.25 4.2V7.3H6.75V4.2H5.25ZM5.25 8.1V9.5H6.75V8.1H5.25Z"
          fill="currentColor"
          fillRule="evenodd"
        />
      ) : (
        <circle cx="6" cy="6" r="4.25" fill="currentColor" />
      )}
    </svg>
  );
}

function QuestionCardHeader(props: {
  readonly locale: Locale;
  readonly question: PendingQuestion;
  readonly referenceNowMs: number;
}): ReactElement {
  const { locale, question, referenceNowMs } = props;
  const machineDisplay = question.machineLabel ?? question.machineCode;
  const machineText = t(locale, "board.machine_label", { label: machineDisplay });

  return (
    <header className="question-card-header">
      <QuestionStatusMark isDanger={question.kind === "login"} />
      <span className="question-number-label">
        {t(locale, "questions.number_label", { number: question.questionNumber })}
      </span>
      <span className="question-agent-label">
        {question.agentName !== null
          ? t(locale, "questions.raw_text", {
            text: formatAgentNameParts(locale, {
              name: question.agentName,
              defaultFolderName: question.agentDefaultFolderName,
              provider: question.provider,
            }),
          })
          : t(locale, "questions.agent_unknown")}
      </span>
      <span className="machine-tag" title={machineText}>{machineText}</span>
      <span className="question-duration">{formatStatusDuration(locale, question.askedAt, referenceNowMs)}</span>
    </header>
  );
}

function QuestionCardFooter(props: {
  readonly locale: Locale;
  readonly question: PendingQuestion;
}): ReactElement {
  const { locale, question } = props;

  return (
    <footer className="question-card-footer">
      <div className="question-card-tags">
        <span className={`question-kind-label question-kind-label--${question.kind}`}>
          {formatQuestionKindLabel(locale, question.kind)}
        </span>
        {question.provider !== null ? (
          <span className="question-meta-sep">{formatProviderLabel(locale, question.provider)}</span>
        ) : null}
        {question.kind === "login" ? (
          <span className="question-mode-label question-mode-label--login">
            {t(locale, "questions.source_login_only_badge")}
          </span>
        ) : !question.answerableOnBoard ? (
          <span className="question-mode-label question-mode-label--terminal" data-testid={`question-terminal-badge-${question.id}`}>
            {t(locale, "questions.source_terminal_only_badge")}
          </span>
        ) : null}
        {question.isWorkerRole ? (
          <span className="question-mode-label question-mode-label--worker">
            {t(locale, "questions.worker_role_badge")}
          </span>
        ) : null}
      </div>
    </footer>
  );
}

function QuestionCardBodyContent(props: {
  readonly locale: Locale;
  readonly question: PendingQuestion;
  readonly isSubmitting: boolean;
  readonly onSubmitAnswer: (
    questionId: QuestionId,
    answer: SubmitQuestionAnswerPayload,
  ) => void;
}): ReactElement | null {
  const { locale, question, isSubmitting, onSubmitAnswer } = props;
  if (question.kind === "login" && question.login !== undefined) {
    return <LoginQuestionBody locale={locale} question={question} detail={question.login} />;
  }
  if (question.kind === "approval" && question.approval !== undefined) {
    return (
      <ApprovalQuestionBody
        locale={locale} question={question} detail={question.approval} isSubmitting={isSubmitting}
        onSubmit={(answer) => { onSubmitAnswer(question.id, answer); }}
      />
    );
  }
  if (question.kind === "ask_user" && question.askUser !== undefined) {
    return (
      <AskUserQuestionBody
        locale={locale} question={question} detail={question.askUser} isSubmitting={isSubmitting}
        onSubmit={(answer) => { onSubmitAnswer(question.id, answer); }}
      />
    );
  }
  return null;
}

export function QuestionCard(props: QuestionCardProps): ReactElement {
  const { locale, question, isSubmitting, onSubmitAnswer } = props;
  const isObservedReadOnly = !question.answerableOnBoard && question.kind !== "login";
  const fallbackScreen =
    question.kind !== "login" ? (question.observedFallbackScreen ?? null) : null;

  return (
    <article
      className={`question-card${isObservedReadOnly ? " question-card--readonly" : ""}`}
      data-testid={`question-card-${question.id}`}
      data-question-kind={question.kind}
      data-answerable={question.answerableOnBoard ? "true" : "false"}
    >
      <QuestionCardHeader
        locale={locale} question={question} referenceNowMs={props.referenceNowMs}
      />
      {isObservedReadOnly ? (
        <div className="question-observed-banner" data-testid={`question-observed-notice-${question.id}`} role="status">
          {t(locale, "questions.observed_notice")}
        </div>
      ) : null}
      <QuestionCardBodyContent
        locale={locale} question={question} isSubmitting={isSubmitting} onSubmitAnswer={onSubmitAnswer}
      />
      {fallbackScreen !== null ? (
        <div className="question-code-section">
          <span className="question-section-label">
            {t(locale, "questions.observed_fallback_screen_label")}
          </span>
          <pre className="question-terminal-pre" data-testid="question-fallback-screen">
            {t(locale, "questions.raw_text", { text: sanitizeTerminalScreenText(fallbackScreen) })}
          </pre>
        </div>
      ) : null}
      <QuestionCardFooter locale={locale} question={question} />
    </article>
  );
}
