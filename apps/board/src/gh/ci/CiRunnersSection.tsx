import type { CiProjectRunners, CiRunner } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useId, type ReactElement } from "react";
import { formatCiTextValue, formatGithubErrorLabel } from "./ci-labels.ts";

export interface CiRunnersSectionProps {
  readonly locale: Locale;
  readonly runners: CiProjectRunners;
}

function CiRunnerRow(props: {
  readonly locale: Locale;
  readonly runner: CiRunner;
}): ReactElement {
  const { locale, runner } = props;
  const availability = t(
    locale,
    runner.online ? "board.ci_runner_online" : "board.ci_runner_offline",
  );
  const activity = t(
    locale,
    runner.busy ? "board.ci_runner_busy" : "board.ci_runner_idle",
  );
  const rowAriaLabel = t(locale, "board.ci_runner_aria", {
    name: runner.name,
    availability,
    activity,
  });

  return (
    <li className="ci-runner-item" aria-label={rowAriaLabel}>
      <span className="ci-runner-name">{formatCiTextValue(locale, runner.name)}</span>
      <span className="ci-runner-states">
        <span
          className={`ci-badge ${runner.online ? "ci-badge--online" : "ci-badge--offline"}`}
        >
          {availability}
        </span>
        <span
          className={`ci-badge ${runner.busy ? "ci-badge--busy" : "ci-badge--idle"}`}
        >
          {activity}
        </span>
      </span>
    </li>
  );
}

/** Renders self-hosted runner statuses or the inline unavailable reason for a project. */
export function CiRunnersSection(props: CiRunnersSectionProps): ReactElement | null {
  const headingId = useId();
  if (props.runners.status === "available" && props.runners.items.length === 0) {
    return null;
  }
  return (
    <section className="ci-runners-section" aria-labelledby={headingId}>
      <h4 id={headingId} className="ci-group-heading">
        {t(props.locale, "board.ci_runners_heading")}
      </h4>
      {props.runners.status === "unavailable" ? (
        <p className="ci-inline-error">
          {formatGithubErrorLabel(props.locale, props.runners.reason)}
        </p>
      ) : (
        <ul className="ci-runner-list">
          {props.runners.items.map((runner) => (
            <CiRunnerRow key={runner.name} locale={props.locale} runner={runner} />
          ))}
        </ul>
      )}
    </section>
  );
}
