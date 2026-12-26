import type { CiRunner } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useId, type ReactElement } from "react";
import {
  formatCiTextValue,
  formatGithubErrorLabel,
  type AggregatedCiRunners,
} from "./ci-labels.ts";

function CiRunnerRow(props: {
  readonly locale: Locale;
  readonly runner: CiRunner;
}): ReactElement {
  const { locale, runner } = props;
  const availability = t(
    locale,
    runner.online ? "board.ci_runner_online" : "board.ci_runner_offline",
  );
  const activity = runner.online
    ? t(
        locale,
        runner.busy ? "board.ci_group_in_progress" : "board.ci_runner_idle",
      )
    : null;
  const rowAriaLabel = activity !== null
    ? t(locale, "board.ci_runner_aria", {
        name: runner.name,
        availability,
        activity,
      })
    : t(locale, "board.ci_runner_offline_aria", {
        name: runner.name,
        availability,
      });

  return (
    <li
      className="flex w-full max-w-full min-w-0 items-center justify-between gap-2 py-2 first:pt-1 last:pb-0.5"
      aria-label={rowAriaLabel}
    >
      <span className="inline-flex min-w-0 flex-1 items-center gap-2">
        <span
          aria-hidden="true"
          className={
            runner.online
              ? "size-2 shrink-0 rounded-full bg-status-reply-fg"
              : "size-2 shrink-0 rounded-full border border-border-strong bg-transparent"
          }
        />
        <span
          title={formatCiTextValue(locale, runner.name)}
          className="min-w-0 truncate text-agent leading-tight font-medium text-text-primary"
        >
          {formatCiTextValue(locale, runner.name)}
        </span>
      </span>
      <span className="inline-flex shrink-0 items-center gap-1.5 text-caption leading-tight whitespace-nowrap text-text-muted">
        <span className={runner.online ? "text-text-secondary" : "text-text-muted"}>
          {availability}
        </span>
        {activity !== null ? (
          <>
            <span aria-hidden="true">
              {t(locale, "conversation.header_meta_separator")}
            </span>
            <span
              className={
                runner.busy ? "font-medium text-status-working-fg" : "text-text-muted"
              }
            >
              {activity}
            </span>
          </>
        ) : null}
      </span>
    </li>
  );
}

/** Renders the aggregated self-hosted runners summary block below all CI project blocks. */
export function CiRunnersSection(props: {
  readonly locale: Locale;
  readonly runners: AggregatedCiRunners;
}): ReactElement | null {
  const { locale, runners } = props;
  const headingId = useId();
  if (runners.items.length === 0 && runners.unavailableReasons.length === 0) {
    return null;
  }

  return (
    <section
      aria-labelledby={headingId}
      className="flex w-full max-w-full min-w-0 flex-col gap-1.5 rounded-xl bg-bg-subtle px-3 py-3"
    >
      <header className="flex min-w-0 items-center justify-between gap-2 px-1">
        <h3
          id={headingId}
          className="m-0 min-w-0 truncate text-project leading-tight font-bold text-text-primary"
        >
          {t(locale, "board.ci_runners_heading")}
        </h3>
      </header>
      {runners.items.length > 0 ? (
        <ul className="m-0 flex w-full max-w-full min-w-0 list-none flex-col divide-y divide-border-subtle px-1 py-0">
          {runners.items.map((runner) => (
            <CiRunnerRow key={runner.name} locale={locale} runner={runner} />
          ))}
        </ul>
      ) : null}
      {runners.unavailableReasons.map((reason) => (
        <p
          key={reason}
          className="m-0 px-1 text-caption leading-body wrap-anywhere text-danger-fg"
        >
          {formatGithubErrorLabel(locale, reason)}
        </p>
      ))}
    </section>
  );
}
