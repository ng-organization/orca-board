import type { ConversationSessionSummary } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { formatBoardApiError } from "../../agents/state/labels.ts";
import type { BoardApiErrorCode, InternalErrorDetail } from "../../shared/api/api-client.ts";
import { DetailedOrFallbackError } from "../../shared/errors/DetailedErrorAlert.tsx";
import { useOfflineNoticeShowsTailscaleHint } from "../../shared/shell/tailscale-hint-context.ts";
import { formatSessionStartedAt } from "./SessionSelector.tsx";

export function ConversationStatusBanners(props: {
  readonly locale: Locale;
  readonly agentExited: boolean;
  readonly viewingPrevious: boolean;
  readonly viewedSession: ConversationSessionSummary | null;
  readonly errorCode: BoardApiErrorCode | null;
  readonly errorDetail: InternalErrorDetail | null;
}): ReactElement {
  const suppressTailscaleHint = useOfflineNoticeShowsTailscaleHint();
  const startedAtText = props.viewedSession !== null ? formatSessionStartedAt(props.locale, props.viewedSession.startedAt) : null;
  const previousLabel = startedAtText !== null
    ? t(props.locale, "conversation.previous_session_history_banner", { time: startedAtText })
    : t(props.locale, "conversation.viewing_previous_banner");
  return (
    <>
      {props.viewingPrevious ? (
        <div role="status" data-testid="previous-session-banner" className="flex shrink-0 items-center justify-center gap-1.5 border-b border-solid border-border-subtle bg-bg-subtle px-3 py-1.5 text-caption leading-tight text-text-muted">
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" className="size-3.5 shrink-0">
            <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.9" />
            <polyline points="12 7 12 12 15.5 14" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span>{previousLabel}</span>
        </div>
      ) : null}
      {props.agentExited ? (
        <div role="status" data-testid="agent-exited-notice" className="shrink-0 border-b border-solid border-border-subtle bg-status-waiting-bg px-3 py-2 text-caption text-status-waiting-fg">
          {t(props.locale, "conversation.agent_exited_notice")}
        </div>
      ) : null}
      {props.errorCode !== null ? (
        <DetailedOrFallbackError
          locale={props.locale}
          detail={props.errorCode === "INTERNAL_ERROR" ? props.errorDetail : null}
          variant="banner"
          testId="conversation-error"
          fallback={(
            <div data-testid="conversation-error" role="alert" className="shrink-0 border-b border-solid border-border-subtle bg-danger-bg px-3 py-2 text-caption text-danger-fg">
              {formatBoardApiError(props.locale, props.errorCode, { suppressTailscaleHint })}
            </div>
          )}
        />
      ) : null}
    </>
  );
}
