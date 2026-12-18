import type {
  LoginQuestionDetail,
  PendingQuestion,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { formatAgentNameParts, formatProviderLabel } from "../agents/state/labels.ts";
import { formatStatusDuration } from "../shared/store/duration.ts";

export interface QuestionCardProps {
  readonly locale: Locale;
  readonly question: PendingQuestion;
  readonly referenceNowMs: number;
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
    <div
      className="question-login-notice"
      data-testid={`question-login-notice-${question.id}`}
      role="status"
    >
      <p className="question-login-text">{notice}</p>
      {detail.reason !== null ? (
        <p className="question-login-reason">
          {t(locale, "questions.raw_text", { text: detail.reason })}
        </p>
      ) : null}
    </div>
  );
}

function QuestionStatusMark(): ReactElement {
  return (
    <svg
      className="question-status-icon question-status-icon--danger"
      viewBox="0 0 12 12"
      aria-hidden="true"
    >
      <path
        d="M6 1.2L11.2 10.4H0.8L6 1.2ZM5.25 4.2V7.3H6.75V4.2H5.25ZM5.25 8.1V9.5H6.75V8.1H5.25Z"
        fill="currentColor"
        fillRule="evenodd"
      />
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
      <QuestionStatusMark />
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
      <span className="question-duration">
        {formatStatusDuration(locale, question.askedAt, referenceNowMs)}
      </span>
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
        <span className="question-kind-label question-kind-label--login">
          {t(locale, "questions.kind_login")}
        </span>
        {question.provider !== null ? (
          <span className="question-meta-sep">
            {formatProviderLabel(locale, question.provider)}
          </span>
        ) : null}
        <span className="question-mode-label question-mode-label--login">
          {t(locale, "questions.source_login_only_badge")}
        </span>
        {question.isWorkerRole ? (
          <span className="question-mode-label question-mode-label--worker">
            {t(locale, "questions.worker_role_badge")}
          </span>
        ) : null}
      </div>
    </footer>
  );
}

export function QuestionCard(props: QuestionCardProps): ReactElement {
  const { locale, question } = props;

  return (
    <article
      className="question-card"
      data-testid={`question-card-${question.id}`}
      data-question-kind={question.kind}
      data-answerable={question.answerableOnBoard ? "true" : "false"}
    >
      <QuestionCardHeader
        locale={locale}
        question={question}
        referenceNowMs={props.referenceNowMs}
      />
      {question.kind === "login" && question.login !== undefined ? (
        <LoginQuestionBody locale={locale} question={question} detail={question.login} />
      ) : null}
      <QuestionCardFooter locale={locale} question={question} />
    </article>
  );
}
