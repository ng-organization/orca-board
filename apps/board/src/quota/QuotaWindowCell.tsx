import {
  classifyQuotaUsageLevel,
  type QuotaUsageLevel,
  type QuotaWindow,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { mergeClassNames } from "../shared/shell/class-names.ts";
import { formatQuotaResetLabel, formatQuotaUnavailableReason } from "./quota-labels.ts";

export interface QuotaWindowCellProps {
  readonly locale: Locale;
  readonly label: LocalizedText;
  readonly window: QuotaWindow;
  readonly referenceNowMs: number;
  readonly hideMobileLabel?: boolean;
}

function pctTextClass(level: QuotaUsageLevel): string {
  switch (level) {
    case "exhausted":
      return "text-danger-fg font-bold";
    case "high":
      return "text-status-waiting-fg font-semibold";
    case "normal":
      return "text-text-primary font-semibold";
  }
}

function barFillClass(level: QuotaUsageLevel): string {
  switch (level) {
    case "exhausted":
      return "bg-danger-solid";
    case "high":
      return "bg-status-waiting-fg";
    case "normal":
      return "bg-accent";
  }
}

function clampPct(usedPct: number): number {
  return Math.max(0, Math.min(100, Math.round(usedPct)));
}

function WindowHeader(props: {
  readonly label: LocalizedText;
  readonly value: LocalizedText;
  readonly valueClass: string;
  readonly hideMobileLabel?: boolean;
}): ReactElement {
  return (
    <div className="flex items-baseline justify-between gap-1.5">
      <span
        className={mergeClassNames(
          "text-caption whitespace-nowrap text-text-muted",
          props.hideMobileLabel === true ? "lg:sr-only" : undefined,
        )}
      >
        {props.label}
      </span>
      <span
        className={mergeClassNames(
          "text-agent leading-tight whitespace-nowrap tabular-nums",
          props.valueClass,
        )}
      >
        {props.value}
      </span>
    </div>
  );
}

function MeasuredWindowCell(props: {
  readonly locale: Locale;
  readonly label: LocalizedText;
  readonly window: Extract<QuotaWindow, { readonly status: "measured" }>;
  readonly referenceNowMs: number;
  readonly hideMobileLabel?: boolean;
}): ReactElement {
  const { locale, label, window: win, referenceNowMs, hideMobileLabel } = props;
  const level = classifyQuotaUsageLevel(win);
  const pct = clampPct(win.usedPct);
  const resetText = formatQuotaResetLabel(locale, win.resetsAt, referenceNowMs);

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <WindowHeader
        label={label}
        value={t(locale, "board.quota_window_pct", { pct })}
        valueClass={pctTextClass(level)}
        {...(hideMobileLabel !== undefined ? { hideMobileLabel } : {})}
      />
      <div
        role="progressbar"
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={t(locale, "board.quota_bar_aria", { window: label, pct })}
        className="h-1.5 w-full overflow-hidden rounded-full bg-bg-raised"
      >
        <div
          className={mergeClassNames("h-full rounded-full", barFillClass(level))}
          style={{ width: `${String(pct)}%` }}
        />
      </div>
      <p
        className={mergeClassNames(
          "m-0 truncate text-caption leading-tight tabular-nums",
          level === "exhausted" ? "font-medium text-danger-fg" : "text-text-muted",
        )}
      >
        {resetText}
      </p>
    </div>
  );
}

export function QuotaWindowCell(props: QuotaWindowCellProps): ReactElement {
  const { locale, label, window: win, referenceNowMs, hideMobileLabel } = props;
  const labelProps = hideMobileLabel !== undefined ? { hideMobileLabel } : {};

  if (win.status === "unlimited") {
    return (
      <div className="flex min-w-0 flex-col gap-1">
        <WindowHeader label={label} value={t(locale, "board.quota_window_unlimited")} valueClass="font-medium text-status-reply-fg" {...labelProps} />
        <div aria-hidden="true" className="h-1.5 w-full rounded-full border border-dashed border-status-reply-fg bg-status-reply-bg" />
      </div>
    );
  }
  if (win.status === "not_reported") {
    return (
      <div className="flex min-w-0 flex-col gap-1">
        <WindowHeader label={label} value={t(locale, "board.quota_window_not_reported")} valueClass="font-medium text-text-muted" {...labelProps} />
        <div aria-hidden="true" className="h-1.5 w-full rounded-full bg-bg-subtle" />
      </div>
    );
  }
  if (win.status === "unavailable") {
    return (
      <div className="flex min-w-0 flex-col gap-1">
        <WindowHeader label={label} value={t(locale, "board.quota_account_unavailable")} valueClass="font-medium text-text-muted" {...labelProps} />
        <p className="m-0 text-caption leading-tight text-text-muted">{formatQuotaUnavailableReason(locale, win.reason)}</p>
      </div>
    );
  }
  return <MeasuredWindowCell locale={locale} label={label} window={win} referenceNowMs={referenceNowMs} {...labelProps} />;
}
