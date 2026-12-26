import { t, type Locale } from "@orca-board/i18n";
import { useEffect, useId, useState, type ReactElement } from "react";
import type { InternalErrorDetail } from "../api/api-client.ts";
import { mergeClassNames } from "../shell/class-names.ts";
import { formatErrorStepLabel } from "./error-steps.ts";
import { useRecentErrorsNavigation } from "./recent-errors-context.ts";

export interface DetailedErrorAlertProps {
  readonly locale: Locale;
  readonly detail: InternalErrorDetail;
  readonly variant?: "banner" | "card" | "inline";
  readonly hideLogShortcut?: boolean;
  readonly testId?: string;
  readonly trailingAction?: ReactElement | null;
  readonly className?: string;
}

const CONTAINER_VARIANT_CLASS: Readonly<Record<NonNullable<DetailedErrorAlertProps["variant"]>, string>> = {
  banner: "border-b border-danger-border bg-danger-bg px-3 py-2",
  card: "rounded-xl border border-danger-border bg-danger-bg px-3 py-2",
  inline: "rounded-lg border border-danger-border bg-danger-bg px-3 py-2",
};

const ACTION_BUTTON_CLASS =
  "inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer appearance-none items-center gap-1.5 rounded-md border border-danger-border bg-bg-surface px-2 py-1 font-sans text-caption leading-tight font-medium whitespace-nowrap text-danger-fg transition-colors hover:bg-bg-raised-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent lg:min-h-8 lg:min-w-0";

function ErrorCircleIcon(): ReactElement {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="mt-0.5 size-4 shrink-0 text-danger-fg"
    >
      <circle cx="12" cy="12" r="10" />
      <line x1="12" y1="8" x2="12" y2="12" />
      <line x1="12" y1="16" x2="12.01" y2="16" />
    </svg>
  );
}

function DetailedErrorActionRow(props: {
  readonly locale: Locale;
  readonly detail: InternalErrorDetail;
  readonly panelId: string;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly onOpenLog: (() => void) | null;
}): ReactElement {
  const { locale, detail, panelId, expanded, onToggle, onOpenLog } = props;
  return (
    <div className="flex w-full max-w-full min-w-0 flex-wrap items-center gap-2">
      {detail.summary !== null ? (
        <button
          type="button"
          aria-expanded={expanded}
          {...(expanded ? { "aria-controls": panelId } : {})}
          onClick={onToggle}
          className={ACTION_BUTTON_CLASS}
        >
          <span
            aria-hidden="true"
            className={mergeClassNames("disclosure-chevron", expanded && "disclosure-chevron--open")}
          />
          <span>{t(locale, expanded ? "errors.detail.hide_reason" : "errors.detail.show_reason")}</span>
        </button>
      ) : null}
      {onOpenLog !== null ? (
        <button type="button" onClick={onOpenLog} className={ACTION_BUTTON_CLASS}>
          {t(locale, "errors.detail.open_log")}
        </button>
      ) : null}
    </div>
  );
}

export function DetailedErrorAlert(props: DetailedErrorAlertProps): ReactElement {
  const { locale, detail, variant = "card", hideLogShortcut = false, trailingAction = null } = props;
  const nav = useRecentErrorsNavigation();
  const [expandedForId, setExpandedForId] = useState<string | null>(null);
  const panelId = useId();
  const expanded = expandedForId === detail.errorId;

  useEffect(() => {
    nav?.notifyRecentError(detail.errorId);
  }, [nav, detail.errorId]);

  const stepLabel = formatErrorStepLabel(locale, detail.step);
  const retryLabel = t(locale, detail.retryable ? "errors.detail.retryable" : "errors.detail.not_retryable");
  const errorIdLabel = t(locale, "errors.detail.id", { errorId: detail.errorId });
  const handleOpenLog = !hideLogShortcut && nav !== null
    ? (): void => { nav.openRecentErrors(detail.errorId); }
    : null;

  return (
    <div
      role="alert"
      data-testid={props.testId}
      className={mergeClassNames(
        "flex w-full max-w-full min-w-0 shrink-0 flex-col gap-2 text-caption leading-body text-danger-fg",
        CONTAINER_VARIANT_CLASS[variant],
        props.className,
      )}
    >
      <div className="flex w-full max-w-full min-w-0 items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <ErrorCircleIcon />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className="min-w-0 font-semibold wrap-anywhere text-danger-fg">{stepLabel}</span>
              <span className="shrink-0 rounded-sm border border-danger-border bg-bg-surface px-1.5 py-px font-mono text-compact leading-tight whitespace-nowrap text-danger-fg tabular-nums">
                {errorIdLabel}
              </span>
            </div>
            <span className="min-w-0 wrap-anywhere text-danger-fg">{retryLabel}</span>
          </div>
        </div>
        {trailingAction !== null ? <div className="flex shrink-0 items-center gap-1.5">{trailingAction}</div> : null}
      </div>
      <DetailedErrorActionRow
        locale={locale}
        detail={detail}
        panelId={panelId}
        expanded={expanded}
        onToggle={() => { setExpandedForId((prev) => (prev === detail.errorId ? null : detail.errorId)); }}
        onOpenLog={handleOpenLog}
      />
      {expanded && detail.summary !== null ? (
        <div
          id={panelId}
          className="w-full max-w-full min-w-0 rounded-md border border-danger-border bg-bg-page px-3 py-2 font-mono text-caption leading-body wrap-anywhere text-text-secondary"
        >
          {t(locale, "errors.recent.raw_value", { value: detail.summary })}
        </div>
      ) : null}
    </div>
  );
}

export function DetailedOrFallbackError(props: {
  readonly locale: Locale;
  readonly detail: InternalErrorDetail | null;
  readonly variant?: DetailedErrorAlertProps["variant"];
  readonly testId?: string;
  readonly fallback: ReactElement;
}): ReactElement {
  if (props.detail === null) return props.fallback;
  return (
    <DetailedErrorAlert
      locale={props.locale}
      detail={props.detail}
      {...(props.variant !== undefined ? { variant: props.variant } : {})}
      {...(props.testId !== undefined ? { testId: props.testId } : {})}
    />
  );
}
