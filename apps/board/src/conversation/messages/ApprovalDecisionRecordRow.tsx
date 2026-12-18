import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import type { ApprovalDecisionRecord } from "../../questions/question-store.ts";

export function ApprovalDecisionRecordRow(props: {
  readonly locale: Locale;
  readonly record: ApprovalDecisionRecord;
}): ReactElement {
  const { locale, record } = props;
  const isApproved = record.kind === "approved";
  const prefix = isApproved
    ? t(locale, "questions.decision_approved")
    : t(locale, "questions.decision_denied");

  return (
    <div
      className="flex max-w-full min-w-0 items-center gap-1.5 px-0.5 py-0.5 text-caption leading-body text-text-muted"
      data-testid={`approval-decision-${record.id}`}
    >
      {isApproved ? (
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="shrink-0 text-text-muted"
          aria-hidden="true"
        >
          <polyline points="20 6 9 17 4 12" />
        </svg>
      ) : (
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="shrink-0 text-text-muted"
          aria-hidden="true"
        >
          <path d="M18 6L6 18M6 6l12 12" />
        </svg>
      )}
      <span className="min-w-0 truncate text-text-muted">
        {prefix}
        <code className="font-mono text-caption text-text-muted">
          {t(locale, "questions.raw_text", { text: record.summary })}
        </code>
      </span>
    </div>
  );
}
