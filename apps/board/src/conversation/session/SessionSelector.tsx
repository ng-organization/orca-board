import type {
  ConversationSessionId,
  ConversationSessionSummary,
} from "@orca-board/contract";
import { formatDate, t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { formatBoardApiError } from "../../agents/state/labels.ts";
import { useOfflineNoticeShowsTailscaleHint } from "../../shared/shell/tailscale-hint-context.ts";
import type { BoardApiErrorCode, InternalErrorDetail } from "../../shared/api/api-client.ts";
import { DetailedErrorAlert } from "../../shared/errors/DetailedErrorAlert.tsx";
import { mergeClassNames } from "../../shared/shell/class-names.ts";

export interface SessionSelectorProps {
  readonly locale: Locale;
  readonly sessions: readonly ConversationSessionSummary[];
  readonly activeSessionId: ConversationSessionId | null;
  readonly loading: boolean;
  readonly errorCode: BoardApiErrorCode | null;
  readonly errorDetail?: InternalErrorDetail | null | undefined;
  readonly onSelectSession: (sessionId: ConversationSessionId | null) => void;
}

export function formatSessionStartedAt(locale: Locale, startedAt: string): string | null {
  const dateMs = Date.parse(startedAt);
  if (!Number.isFinite(dateMs)) return null;
  return formatDate(locale, dateMs, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function findPrimaryCurrentSessionId(
  sessions: readonly ConversationSessionSummary[],
): ConversationSessionId | null {
  for (let i = sessions.length - 1; i >= 0; i -= 1) {
    const item = sessions[i];
    if (item !== undefined && item.isCurrent) return item.sessionId;
  }
  return null;
}

function SessionRowChevron(): ReactElement {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" className="size-4 shrink-0 text-text-muted">
      <polyline
        points="9 6 15 12 9 18"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function SessionListItem(props: {
  readonly locale: Locale;
  readonly session: ConversationSessionSummary;
  readonly isSelected: boolean;
  readonly showCurrentBadge: boolean;
  readonly onSelect: (sessionId: ConversationSessionId | null) => void;
}): ReactElement {
  const { locale, session, isSelected, showCurrentBadge, onSelect } = props;
  const startedAtText = formatSessionStartedAt(locale, session.startedAt);
  const trimmedTitle = session.title !== null ? session.title.trim() : "";

  return (
    <li className="min-w-0 max-w-full">
      <button
        type="button"
        data-testid={`session-item-${session.sessionId}`}
        onClick={() => {
          onSelect(showCurrentBadge ? null : session.sessionId);
        }}
        className={mergeClassNames(
          "flex w-full max-w-full min-w-0 cursor-pointer appearance-none items-center justify-between gap-3 rounded-xl border-0 px-3 py-3 text-left font-sans text-text-primary transition-colors hover:bg-bg-raised-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent",
          isSelected ? "bg-bg-raised" : "bg-bg-subtle",
        )}
      >
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex min-w-0 items-center justify-between gap-2">
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <span className="truncate text-agent leading-tight font-semibold text-text-primary">
                {t(locale, "conversation.session_item_label", { order: session.order })}
              </span>
              {showCurrentBadge ? (
                <span className="inline-flex shrink-0 items-center rounded-full bg-status-working-bg px-2 py-0.5 text-caption leading-tight font-semibold whitespace-nowrap text-status-working-fg">
                  {t(locale, "conversation.session_current_badge")}
                </span>
              ) : null}
            </span>
            {startedAtText !== null ? (
              <span className="shrink-0 text-caption leading-tight whitespace-nowrap text-text-muted tabular-nums">
                {t(locale, "conversation.raw_text", { text: startedAtText })}
              </span>
            ) : null}
          </span>
          {trimmedTitle.length > 0 ? (
            <span className="min-w-0 truncate text-caption leading-body text-text-muted">
              {t(locale, "conversation.raw_text", { text: trimmedTitle })}
            </span>
          ) : null}
        </span>
        <SessionRowChevron />
      </button>
    </li>
  );
}

export function SessionSelector(props: SessionSelectorProps): ReactElement {
  const { locale, sessions, activeSessionId, loading, errorCode, onSelectSession } = props;
  const suppressTailscaleHint = useOfflineNoticeShowsTailscaleHint();
  const currentBadgeSessionId = findPrimaryCurrentSessionId(sessions);

  return (
    <div
      data-testid="sessions-drawer"
      className="flex min-h-0 w-full max-w-full min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-auto overscroll-y-contain pb-(--space-safe-bottom)"
    >
      <div className="mx-auto flex w-full max-w-(--size-desktop-content-max) min-w-0 flex-col px-3 pt-3 pb-4">
        {loading ? (
          <p role="status" className="m-0 py-6 text-center text-caption leading-body text-text-muted">
            {t(locale, "conversation.sessions_loading")}
          </p>
        ) : errorCode !== null ? (
          errorCode === "INTERNAL_ERROR" && props.errorDetail !== undefined && props.errorDetail !== null ? (
            <DetailedErrorAlert locale={locale} detail={props.errorDetail} variant="card" />
          ) : (
            <p role="alert" className="m-0 rounded-xl bg-danger-bg px-3 py-2 text-caption leading-body text-danger-fg">
              {formatBoardApiError(locale, errorCode, { suppressTailscaleHint })}
            </p>
          )
        ) : sessions.length === 0 ? (
          <p className="m-0 py-6 text-center text-caption leading-body text-text-muted">
            {t(locale, "conversation.sessions_empty")}
          </p>
        ) : (
          <ul className="m-0 flex w-full max-w-full min-w-0 list-none flex-col gap-1.5 p-0">
            {[...sessions].reverse().map((session) => (
              <SessionListItem
                key={session.sessionId}
                locale={locale}
                session={session}
                isSelected={
                  activeSessionId === session.sessionId ||
                  (activeSessionId === null && session.sessionId === currentBadgeSessionId)
                }
                showCurrentBadge={session.sessionId === currentBadgeSessionId}
                onSelect={onSelectSession}
              />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
