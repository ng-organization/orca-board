import { t, type Locale } from "@orca-board/i18n";
import { Fragment, type ReactElement } from "react";
import {
  SCREEN_BOX_CHEVRON,
  parseScreenApprovalBoxText,
  type ScreenApprovalBoxRow,
} from "./approval-readonly-reason.ts";

const SCREEN_BOX_CLASS =
  "m-0 max-h-(--size-code-pre-max-height) min-h-0 w-full max-w-full min-w-0 overflow-x-hidden overflow-y-auto rounded-lg border border-solid border-border-subtle bg-terminal-bg px-3 py-2 font-mono text-caption leading-body text-terminal-fg";

const HOME_BADGE_CLASS =
  "inline rounded-sm border border-solid border-accent-border bg-accent-bg px-1 text-accent";

function ScreenApprovalRowView(props: {
  readonly locale: Locale;
  readonly row: ScreenApprovalBoxRow;
}): ReactElement {
  const { locale, row } = props;
  if (row.kind === "separator") {
    return (
      <hr className="my-1 w-full border-0 border-t border-dashed border-border-strong" />
    );
  }
  return (
    <div className="flex min-w-0 items-baseline">
      <span aria-hidden="true" className="shrink-0 select-none text-text-muted">
        {t(locale, "questions.raw_text", { text: SCREEN_BOX_CHEVRON })}
      </span>
      <span className="min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere">
        {row.segments.map((seg) =>
          seg.isHomeMarker ? (
            <span key={seg.key} className={HOME_BADGE_CLASS}>
              {t(locale, "questions.raw_text", { text: seg.text })}
            </span>
          ) : (
            <Fragment key={seg.key}>
              {t(locale, "questions.raw_text", { text: seg.text })}
            </Fragment>
          ),
        )}
      </span>
    </div>
  );
}

export function ApprovalScreenBox(props: {
  readonly locale: Locale;
  readonly commandText: string;
}): ReactElement {
  const { locale, commandText } = props;
  const parsed = parseScreenApprovalBoxText(commandText);
  return (
    <div className="flex min-h-0 w-full min-w-0 flex-col gap-1.5 overflow-y-auto">
      <div className={SCREEN_BOX_CLASS} data-testid="question-command-text">
        {parsed.rows.map((row) => (
          <ScreenApprovalRowView key={row.key} locale={locale} row={row} />
        ))}
      </div>
      <p className="m-0 text-caption leading-compact wrap-anywhere text-text-muted">
        {t(locale, "approval_screen_box.chevron_note")}
      </p>
      {parsed.hasHomeMarker ? (
        <p className="m-0 text-caption leading-compact wrap-anywhere text-text-muted">
          {t(locale, "approval_screen_box.home_note")}
        </p>
      ) : null}
    </div>
  );
}
