import type { ConversationSessionSummary, ConversationUnknownReason } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { formatBoardApiError } from "../../agents/state/labels.ts";
import type { BoardApiErrorCode, InternalErrorDetail } from "../../shared/api/api-client.ts";
import { DetailedOrFallbackError } from "../../shared/errors/DetailedErrorAlert.tsx";
import { useOfflineNoticeShowsTailscaleHint } from "../../shared/shell/tailscale-hint-context.ts";
import type { ConversationViewMode } from "./conversation-store.ts";
import { formatSessionStartedAt } from "./SessionSelector.tsx";
import { formatUnknownReason } from "./unknown-reason-labels.ts";

function isSoftRetryingConversationError(code: BoardApiErrorCode | null): boolean {
  return (
    code === "CONVERSATION_LOCATE_TEMPORARILY_UNAVAILABLE" ||
    code === "MACHINE_BUSY_TIMEOUT"
  );
}

export interface ConversationStatusBannersProps {
  readonly locale: Locale;
  readonly agentExited: boolean;
  readonly viewingPrevious: boolean;
  readonly viewedSession: ConversationSessionSummary | null;
  readonly refreshingCached: boolean;
  readonly mode: ConversationViewMode;
  /** Set while the last known conversation stands in for one that could not be looked up. */
  readonly outdatedReason: ConversationUnknownReason | null;
  readonly errorCode: BoardApiErrorCode | null;
  readonly errorDetail: InternalErrorDetail | null;
}

function PreviousSessionBanner(props: {
  readonly locale: Locale;
  readonly viewedSession: ConversationSessionSummary | null;
}): ReactElement {
  const startedAtText =
    props.viewedSession !== null
      ? formatSessionStartedAt(props.locale, props.viewedSession.startedAt)
      : null;
  const previousLabel =
    startedAtText !== null
      ? t(props.locale, "conversation.previous_session_history_banner", { time: startedAtText })
      : t(props.locale, "conversation.viewing_previous_banner");
  return (
    <div
      role="status"
      data-testid="previous-session-banner"
      className="flex shrink-0 items-center justify-center gap-1.5 border-b border-solid border-border-subtle bg-bg-subtle px-3 py-1.5 text-caption leading-tight text-text-muted"
    >
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" className="size-3.5 shrink-0">
        <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.9" />
        <polyline points="12 7 12 12 15.5 14" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <span>{previousLabel}</span>
    </div>
  );
}

function UpdatingCachedBanner(props: { readonly locale: Locale }): ReactElement {
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="conversation-updating-banner"
      className="flex w-full max-w-full min-w-0 shrink-0 items-center justify-center gap-1.5 border-b border-solid border-border-subtle bg-bg-subtle px-3 py-1.5 text-caption leading-tight text-text-muted"
    >
      <span
        aria-hidden="true"
        className="inline-block size-3 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent motion-reduce:animate-none"
      />
      <span className="truncate">{t(props.locale, "conversation.updating_cached")}</span>
    </div>
  );
}

export function ConversationStatusBanners(
  props: ConversationStatusBannersProps,
): ReactElement {
  const suppressTailscaleHint = useOfflineNoticeShowsTailscaleHint();
  const isSoftRetry = isSoftRetryingConversationError(props.errorCode);
  const showSoftRetryBanner =
    isSoftRetry &&
    !(props.errorCode === "CONVERSATION_LOCATE_TEMPORARILY_UNAVAILABLE" && props.mode === "loading");
  return (
    <>
      {props.viewingPrevious ? (
        <PreviousSessionBanner locale={props.locale} viewedSession={props.viewedSession} />
      ) : null}
      {props.refreshingCached && !props.viewingPrevious ? (
        <UpdatingCachedBanner locale={props.locale} />
      ) : null}
      {props.agentExited ? (
        <div
          role="status"
          data-testid="agent-exited-notice"
          className="shrink-0 border-b border-solid border-border-subtle bg-status-waiting-bg px-3 py-2 text-caption text-status-waiting-fg"
        >
          {t(props.locale, "conversation.agent_exited_notice")}
        </div>
      ) : null}
      {props.outdatedReason !== null ? (
        <div
          role="status"
          data-testid="conversation-outdated-notice"
          className="shrink-0 border-b border-solid border-border-subtle bg-status-waiting-bg px-3 py-2 text-caption text-status-waiting-fg"
        >
          {t(props.locale, "conversation.possibly_outdated_notice", { reason: formatUnknownReason(props.locale, props.outdatedReason) })}
        </div>
      ) : null}
      {showSoftRetryBanner && props.errorCode !== null ? (
        <div data-testid="conversation-retrying" role="status" className="shrink-0 border-b border-solid border-border-subtle bg-bg-subtle px-3 py-2 text-caption text-text-muted">
          {formatBoardApiError(props.locale, props.errorCode, { suppressTailscaleHint })}
        </div>
      ) : null}
      {props.errorCode !== null && !isSoftRetry ? (
        <DetailedOrFallbackError
          locale={props.locale}
          detail={props.errorCode === "INTERNAL_ERROR" ? props.errorDetail : null}
          variant="banner"
          testId="conversation-error"
          fallback={(
            <div
              data-testid="conversation-error"
              role="alert"
              className="shrink-0 border-b border-solid border-border-subtle bg-danger-bg px-3 py-2 text-caption text-danger-fg"
            >
              {formatBoardApiError(props.locale, props.errorCode, { suppressTailscaleHint })}
            </div>
          )}
        />
      ) : null}
    </>
  );
}
