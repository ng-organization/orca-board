import type {
  ConversationSessionId,
  ConversationSessionSummary,
} from "@orca-board/contract";
import { formatDate, t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import type { BoardApiErrorCode } from "../../shared/api/api-client.ts";
import { formatBoardApiError } from "../../agents/state/labels.ts";

export interface SessionSelectorProps {
  readonly locale: Locale;
  readonly sessions: readonly ConversationSessionSummary[];
  readonly activeSessionId: ConversationSessionId | null;
  readonly loading: boolean;
  readonly errorCode: BoardApiErrorCode | null;
  readonly onSelectSession: (sessionId: ConversationSessionId | null) => void;
}

function SessionListItem(props: {
  readonly locale: Locale;
  readonly session: ConversationSessionSummary;
  readonly isSelected: boolean;
  readonly onSelect: (sessionId: ConversationSessionId | null) => void;
}): ReactElement {
  const { locale, session, isSelected, onSelect } = props;
  const dateMs = Date.parse(session.lastActivityAt);
  return (
    <li className="session-list-item">
      <button
        type="button"
        className={`session-item-button${isSelected ? " session-item-button--active" : ""}`}
        data-testid={`session-item-${session.sessionId}`}
        onClick={() => {
          onSelect(session.isCurrent ? null : session.sessionId);
        }}
      >
        <span className="session-item-main">
          <span className="session-item-order">
            {t(locale, "conversation.session_item_label", { order: session.order })}
          </span>
          {session.isCurrent ? (
            <span className="session-current-badge">
              {t(locale, "conversation.session_current_badge")}
            </span>
          ) : null}
        </span>
        {session.title !== null ? (
          <span className="session-item-title">
            {t(locale, "conversation.raw_text", { text: session.title })}
          </span>
        ) : null}
        {Number.isFinite(dateMs) ? (
          <span className="session-item-time">
            {formatDate(locale, dateMs, {
              month: "short",
              day: "numeric",
              hour: "2-digit",
              minute: "2-digit",
            })}
          </span>
        ) : null}
      </button>
    </li>
  );
}

export function SessionSelector(props: SessionSelectorProps): ReactElement {
  const { locale, sessions, activeSessionId, loading, errorCode, onSelectSession } =
    props;

  return (
    <div className="sessions-drawer" data-testid="sessions-drawer">
      <div className="sessions-drawer-header">
        <span className="sessions-drawer-title">
          {t(locale, "conversation.sessions_title")}
        </span>
      </div>
      {loading ? (
        <p className="sessions-empty-text">
          {t(locale, "conversation.sessions_loading")}
        </p>
      ) : errorCode !== null ? (
        <p className="inline-error-text" role="alert">
          {formatBoardApiError(locale, errorCode)}
        </p>
      ) : sessions.length === 0 ? (
        <p className="sessions-empty-text">
          {t(locale, "conversation.sessions_empty")}
        </p>
      ) : (
        <ul className="sessions-list">
          {[...sessions].reverse().map((session) => (
            <SessionListItem
              key={session.sessionId}
              locale={locale}
              session={session}
              isSelected={
                activeSessionId === session.sessionId ||
                (activeSessionId === null && session.isCurrent)
              }
              onSelect={onSelectSession}
            />
          ))}
        </ul>
      )}
    </div>
  );
}
