import type { RecentErrorEntry, RecentErrorId } from "@orca-board/contract";
import { formatDate, t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { useId, useState, type ReactElement } from "react";
import type { BoardApiErrorCode, InternalErrorDetail } from "../../shared/api/api-client.ts";
import { DetailedErrorAlert } from "../../shared/errors/DetailedErrorAlert.tsx";
import { formatErrorStepLabel } from "../../shared/errors/error-steps.ts";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import { useOfflineNoticeShowsTailscaleHint } from "../../shared/shell/tailscale-hint-context.ts";
import { formatBoardApiError } from "../state/labels.ts";
import type { RecentErrorsListState } from "./use-recent-errors.ts";

export interface RecentErrorsPageProps {
  readonly locale: Locale;
  readonly state: RecentErrorsListState;
  readonly highlightedErrorId?: RecentErrorId | null | undefined;
  readonly onRetry: () => void;
}

function formatRecentErrorTime(locale: Locale, isoTimestamp: string): string {
  const parsedMs = Date.parse(isoTimestamp);
  if (!Number.isFinite(parsedMs)) return isoTimestamp;
  return formatDate(locale, parsedMs, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

type ErrorReason = NonNullable<RecentErrorEntry["reason"]>;

/** 名字合起来最多这么长，放不下就少列几个；个数认 `reason.count`。至少列一个。 */
const NAMES_MAX_LENGTH = 72;

const REASON_KEYS = {
  role_cli_unreachable: { one: "errors.role_cli.unreachable_one", many: "errors.role_cli.unreachable_many" },
  role_cli_records_unreadable: { one: "errors.role_cli.records_unreadable_one", many: "errors.role_cli.records_unreadable_many" },
  role_cli_launch_files_missing: { one: "errors.role_cli.launch_files_missing_one", many: "errors.role_cli.launch_files_missing_many" },
  role_cli_write_failed: { one: "errors.role_cli.write_failed_one", many: "errors.role_cli.write_failed_many" },
  role_cli_disk_full: { one: "errors.role_cli.disk_full_one", many: "errors.role_cli.disk_full_many" },
} as const satisfies Record<ErrorReason["code"], unknown>;

function formatReason(locale: Locale, reason: ErrorReason): LocalizedText {
  const separator = t(locale, "errors.role_cli.name_separator");
  let shown = reason.names.slice(0, 1);
  for (const name of reason.names.slice(1)) {
    if ([...shown, name].join(separator).length > NAMES_MAX_LENGTH) break;
    shown = [...shown, name];
  }
  const joined = shown.join(separator);
  const names = shown.length < reason.count ? t(locale, "errors.role_cli.names_cut", { names: joined }) : joined;
  const keys = REASON_KEYS[reason.code];
  return reason.count === 1
    ? t(locale, keys.one, { names: joined })
    : t(locale, keys.many, { names, count: reason.count });
}

function RecentErrorsRetryButton(props: {
  readonly locale: Locale;
  readonly disabled: boolean;
  readonly onRetry: () => void;
}): ReactElement {
  return (
    <button
      type="button"
      disabled={props.disabled}
      onClick={props.onRetry}
      className="inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border-strong bg-bg-raised px-3 py-1 text-caption leading-tight font-medium whitespace-nowrap text-text-primary transition-colors hover:bg-bg-raised-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50 lg:min-h-8 lg:min-w-0"
    >
      {t(props.locale, "errors.recent.retry")}
    </button>
  );
}

function RecentErrorsFailureNotice(props: {
  readonly locale: Locale;
  readonly errorCode: BoardApiErrorCode;
  readonly errorDetail: InternalErrorDetail | null;
  readonly isRefreshing: boolean;
  readonly onRetry: () => void;
}): ReactElement {
  const suppressTailscaleHint = useOfflineNoticeShowsTailscaleHint();
  const retryBtn = (
    <RecentErrorsRetryButton locale={props.locale} disabled={props.isRefreshing} onRetry={props.onRetry} />
  );
  if (props.errorDetail !== null) {
    return (
      <DetailedErrorAlert
        locale={props.locale}
        detail={props.errorDetail}
        variant="card"
        hideLogShortcut
        trailingAction={retryBtn}
      />
    );
  }
  return (
    <div
      role="alert"
      className="flex w-full max-w-full min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-danger-border bg-danger-bg px-3 py-2 text-caption leading-body text-danger-fg"
    >
      <p className="m-0 min-w-0 flex-1 wrap-anywhere">
        {formatBoardApiError(props.locale, props.errorCode, { suppressTailscaleHint })}
      </p>
      {retryBtn}
    </div>
  );
}

function RecentErrorCard(props: {
  readonly locale: Locale;
  readonly entry: RecentErrorEntry;
  readonly highlighted: boolean;
}): ReactElement {
  const { locale, entry, highlighted } = props;
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  const stepLabel: LocalizedText = formatErrorStepLabel(locale, entry.step);
  const countLabel: LocalizedText = t(locale, "errors.recent.count", { count: entry.count });
  const retryLabel: LocalizedText = t(
    locale,
    entry.retryable ? "errors.detail.retryable" : "errors.detail.not_retryable",
  );
  const timeText = formatRecentErrorTime(locale, entry.lastSeenAt);

  return (
    <li
      data-testid={`recent-error-row-${entry.errorId}`}
      data-highlighted={highlighted ? "true" : undefined}
      className={mergeClassNames(
        "flex w-full max-w-full min-w-0 flex-col gap-1.5 rounded-xl border px-3 py-2",
        highlighted
          ? "border-accent bg-accent-bg"
          : "border-border-subtle bg-bg-surface",
      )}
    >
      <div className="flex w-full max-w-full min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="min-w-0 text-agent leading-tight font-semibold wrap-anywhere text-text-primary">
            {stepLabel}
          </span>
          <span className="shrink-0 rounded-sm border border-danger-border bg-danger-bg px-1.5 py-0.5 font-mono text-compact leading-tight font-medium whitespace-nowrap text-danger-fg tabular-nums">
            {t(locale, "errors.recent.raw_value", { value: entry.errorId })}
          </span>
        </div>
        <span className="shrink-0 rounded-full bg-bg-raised px-2 py-0.5 font-mono text-caption leading-tight font-medium whitespace-nowrap text-text-secondary tabular-nums">
          {countLabel}
        </span>
      </div>
      <div className="flex w-full max-w-full min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-caption leading-tight text-text-muted">
        <time className="min-w-0 wrap-anywhere tabular-nums" dateTime={entry.lastSeenAt}>
          {t(locale, "errors.recent.last_seen", { time: timeText })}
        </time>
        {/* 带原因码的说明里写了怎么办，再写能不能重试会打架。 */}
        {entry.reason === undefined ? <span className="min-w-0 wrap-anywhere">{retryLabel}</span> : null}
      </div>
      {entry.reason === undefined ? (
        <div className="flex w-full max-w-full min-w-0 flex-col items-start gap-1.5">
          <button
            type="button"
            aria-expanded={expanded}
            {...(expanded ? { "aria-controls": panelId } : {})}
            onClick={() => { setExpanded((prev) => !prev); }}
            className="inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer appearance-none items-center gap-1.5 rounded-md border border-border-subtle bg-bg-page px-2 py-1 font-sans text-caption leading-tight font-medium whitespace-nowrap text-text-secondary transition-colors hover:bg-bg-raised-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent lg:min-h-8 lg:min-w-0"
          >
            <span
              aria-hidden="true"
              className={mergeClassNames("disclosure-chevron", expanded && "disclosure-chevron--open")}
            />
            <span>{t(locale, expanded ? "errors.detail.hide_reason" : "errors.detail.show_reason")}</span>
          </button>
          {expanded ? (
            <p
              id={panelId}
              className="m-0 w-full max-w-full min-w-0 rounded-md bg-bg-page px-3 py-1.5 font-mono text-caption leading-body wrap-anywhere text-text-secondary"
            >
              {t(locale, "errors.recent.raw_value", { value: entry.summary })}
            </p>
          ) : null}
        </div>
      ) : (
        <p className="m-0 w-full max-w-full min-w-0 rounded-md bg-bg-page px-3 py-1.5 text-caption leading-body wrap-anywhere text-text-secondary">
          {formatReason(locale, entry.reason)}
        </p>
      )}
    </li>
  );
}

export function RecentErrorsRefreshButton(props: {
  readonly locale: Locale;
  readonly disabled: boolean;
  readonly spinning: boolean;
  readonly onRefresh: () => void;
}): ReactElement {
  return (
    <button
      type="button"
      data-testid="recent-errors-refresh-button"
      disabled={props.disabled}
      onClick={props.onRefresh}
      className="inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-border-strong bg-bg-subtle px-3 text-caption leading-tight font-medium whitespace-nowrap text-text-primary transition-colors hover:bg-bg-raised-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-55 lg:min-h-9 lg:min-w-0"
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        className={props.spinning ? "size-3.5 shrink-0 animate-spin" : "size-3.5 shrink-0"}
      >
        <path d="M20 12a8 8 0 1 1-2.34-5.66L20 8.7" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
        <polyline points="20 3.5 20 8.7 14.8 8.7" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <span>{t(props.locale, props.spinning ? "errors.recent.refreshing" : "errors.recent.refresh")}</span>
    </button>
  );
}

export function RecentErrorsPage(props: RecentErrorsPageProps): ReactElement {
  const { locale, state, highlightedErrorId = null, onRetry } = props;

  return (
    <div
      data-testid="recent-errors-page"
      className="box-border flex w-full max-w-full min-w-0 flex-col gap-3 px-3 pt-3 pb-4"
    >
      {state.status === "loading" ? (
        <p role="status" className="m-0 rounded-xl bg-bg-surface p-4 text-caption leading-body text-text-muted">
          {t(locale, "errors.recent.loading")}
        </p>
      ) : null}
      {state.status === "error" ? (
        <RecentErrorsFailureNotice
          locale={locale}
          errorCode={state.errorCode}
          errorDetail={state.errorDetail}
          isRefreshing={state.isRefreshing}
          onRetry={onRetry}
        />
      ) : null}
      {state.status === "ready" && state.refreshErrorCode !== null ? (
        <RecentErrorsFailureNotice
          locale={locale}
          errorCode={state.refreshErrorCode}
          errorDetail={state.refreshErrorDetail}
          isRefreshing={state.isRefreshing}
          onRetry={onRetry}
        />
      ) : null}
      {state.status === "ready" && state.items.length === 0 ? (
        <p className="m-0 rounded-xl bg-bg-surface p-4 text-body leading-body text-text-muted">
          {t(locale, "errors.recent.empty")}
        </p>
      ) : null}
      {state.status === "ready" && state.items.length > 0 ? (
        <ul
          data-testid="recent-errors-list"
          className="m-0 flex w-full max-w-full min-w-0 list-none flex-col gap-2 p-0"
        >
          {state.items.map((entry) => (
            <RecentErrorCard
              key={entry.errorId}
              locale={locale}
              entry={entry}
              highlighted={highlightedErrorId === entry.errorId}
            />
          ))}
        </ul>
      ) : null}
    </div>
  );
}
