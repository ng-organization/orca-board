import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { formatBoardApiError } from "../../agents/state/labels.ts";
import { useOfflineNoticeShowsTailscaleHint } from "../../shared/shell/tailscale-hint-context.ts";
import type { BoardApiErrorCode } from "../../shared/api/api-client.ts";

export function PairingTopBar(props: {
  readonly locale: Locale;
  readonly onToggleLocale?: (() => void) | undefined;
}): ReactElement {
  return (
    <header className="mx-auto flex w-full max-w-(--size-note-max-width) min-w-0 shrink-0 items-center justify-between gap-2 py-1">
      <span className="inline-flex min-w-0 items-center gap-2">
        <span
          aria-hidden="true"
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-border-subtle bg-bg-surface text-text-primary"
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <rect x="3" y="4" width="18" height="16" rx="3" />
            <polyline points="7 10 10.5 13 7 16" />
            <line x1="13" y1="16" x2="17" y2="16" />
          </svg>
        </span>
        <span className="truncate text-body leading-tight font-bold text-text-primary">
          {t(props.locale, "board.brand_name")}
        </span>
      </span>
      <button
        type="button"
        data-testid="locale-toggle"
        aria-label={t(props.locale, "board.locale_toggle_aria")}
        onClick={() => {
          props.onToggleLocale?.();
        }}
        className="inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-lg border-0 bg-bg-raised px-3 py-1.5 text-caption leading-tight font-medium whitespace-nowrap text-text-secondary hover:bg-bg-raised-hover hover:text-text-primary lg:min-h-0 lg:min-w-0"
      >
        {t(props.locale, "board.locale_toggle_short")}
      </button>
    </header>
  );
}

export function PairingInlineAlert(props: {
  readonly locale: Locale;
  readonly errorCode: BoardApiErrorCode;
  readonly rateLimitRetrySeconds?: number | null | undefined;
}): ReactElement {
  const suppressTailscaleHint = useOfflineNoticeShowsTailscaleHint();
  return (
    <div
      role="alert"
      data-testid="error-banner"
      className="flex min-w-0 items-start gap-2 rounded-xl border border-danger-border bg-danger-bg px-3 py-2 text-caption leading-body text-danger-fg"
    >
      <svg
        aria-hidden="true"
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="mt-0.5 shrink-0"
      >
        <circle cx="12" cy="12" r="10" />
        <line x1="12" y1="8" x2="12" y2="12" />
        <line x1="12" y1="16" x2="12.01" y2="16" />
      </svg>
      <span className="min-w-0 wrap-anywhere">
        {props.errorCode === "UNAUTHORIZED"
          ? t(props.locale, "board.pairing_expired")
          : formatBoardApiError(props.locale, props.errorCode, {
              retryAfterSeconds: props.rateLimitRetrySeconds,
              suppressTailscaleHint,
            })}
      </span>
    </div>
  );
}

const A2HS_STEP_KEYS = [
  "board.pairing_a2hs_step_share",
  "board.pairing_a2hs_step_add",
  "board.pairing_a2hs_step_open",
] as const;

export function HomeScreenGuideCard(props: { readonly locale: Locale }): ReactElement {
  const { locale } = props;

  return (
    <section
      className="mx-auto flex w-full max-w-(--size-note-max-width) min-w-0 flex-col gap-4"
      data-testid="auth-required"
    >
      <div className="flex flex-col gap-1.5">
        <h2 className="m-0 text-project leading-tight font-bold wrap-anywhere text-text-primary">
          {t(locale, "board.pairing_a2hs_title")}
        </h2>
        <p className="m-0 text-caption leading-body wrap-anywhere text-text-muted">
          {t(locale, "board.pairing_a2hs_body")}
        </p>
      </div>
      <ol className="m-0 flex list-none flex-col divide-y divide-border-subtle rounded-xl bg-bg-surface px-4 py-1">
        {A2HS_STEP_KEYS.map((stepKey, index) => (
          <li key={stepKey} className="flex min-w-0 items-start gap-3 py-3">
            <span
              aria-hidden="true"
              className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-accent-bg text-caption leading-tight font-semibold text-accent"
            >
              {t(locale, "board.pairing_a2hs_step_number", { step: String(index + 1) })}
            </span>
            <span className="min-w-0 text-agent leading-body wrap-anywhere text-text-primary">
              {t(locale, stepKey)}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}

export function PairingExchangingCard(props: {
  readonly locale: Locale;
  readonly deviceName: string;
  readonly formattedShortCode: string | null;
}): ReactElement {
  const { locale, deviceName, formattedShortCode } = props;
  const hasDevice = deviceName.trim().length > 0;
  return (
    <section
      className="mx-auto my-4 flex w-full max-w-(--size-note-max-width) min-w-0 flex-col items-center justify-center gap-3 rounded-xl bg-bg-surface px-6 py-8 text-center"
      data-testid="auth-exchanging"
    >
      <span
        aria-hidden="true"
        className="inline-flex size-12 items-center justify-center rounded-full bg-status-working-bg text-status-working-fg"
      >
        <svg viewBox="0 0 24 24" fill="none" className="size-6 animate-spin">
          <circle
            cx="12"
            cy="12"
            r="9"
            stroke="currentColor"
            strokeWidth="2.4"
            className="opacity-25"
          />
          <path
            d="M21 12a9 9 0 0 0-9-9"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinecap="round"
          />
        </svg>
      </span>
      <h2 className="m-0 text-project leading-tight font-bold wrap-anywhere text-text-primary">
        {t(locale, "board.auth_exchanging_title")}
      </h2>
      <p className="m-0 max-w-xs text-caption leading-body wrap-anywhere text-text-muted">
        {t(locale, "board.auth_exchanging_body")}
      </p>
      {hasDevice ? (
        <span className="text-caption leading-tight wrap-anywhere text-text-muted">
          {formattedShortCode !== null
            ? t(locale, "board.auth_exchanging_meta_short_code", {
                deviceName,
                shortCode: formattedShortCode,
              })
            : t(locale, "board.auth_exchanging_meta_device", { deviceName })}
        </span>
      ) : null}
    </section>
  );
}

export function PairingSuccessCard(props: {
  readonly locale: Locale;
  readonly deviceName: string;
  readonly onEnterBoard?: (() => void) | undefined;
}): ReactElement {
  const { locale, deviceName } = props;
  return (
    <section
      className="mx-auto my-4 flex w-full max-w-(--size-note-max-width) min-w-0 flex-col items-center justify-center gap-3 rounded-xl bg-bg-surface px-6 py-8 text-center"
      data-testid="auth-pair-success"
    >
      <span
        aria-hidden="true"
        className="inline-flex size-12 items-center justify-center rounded-full bg-status-reply-bg text-status-reply-fg"
      >
        <svg
          width="24"
          height="24"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <polyline points="20 6 9 17 4 12" />
        </svg>
      </span>
      <h2 className="m-0 text-project leading-tight font-bold wrap-anywhere text-text-primary">
        {t(locale, "board.auth_pair_success_title")}
      </h2>
      <p className="m-0 max-w-xs text-caption leading-body wrap-anywhere text-text-muted">
        {t(locale, "board.auth_pair_success_body", { deviceName })}
      </p>
      <button
        type="button"
        data-testid="auth-pair-enter-board"
        onClick={() => {
          props.onEnterBoard?.();
        }}
        className="mt-2 inline-flex min-h-11 w-full cursor-pointer items-center justify-center rounded-xl border-0 bg-text-primary px-4 py-2 text-agent leading-body font-semibold text-bg-page hover:opacity-90 lg:min-h-0"
      >
        {t(locale, "board.auth_pair_success_enter")}
      </button>
    </section>
  );
}
