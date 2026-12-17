import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { ReactElement } from "react";
import type { BoardApiErrorCode } from "../../shared/api/api-client.ts";
import type { BoardConnectionState } from "../state/board-store.ts";
import { formatBoardApiError, formatConnectionLabel } from "../state/labels.ts";

export interface BoardAlertsProps {
  readonly locale: Locale;
  readonly versionMismatch: boolean;
  readonly offlineDuration?: LocalizedText | null;
  readonly activeError: BoardApiErrorCode | null;
  readonly rateLimitRetrySeconds?: number | null | undefined;
  readonly onDismissError: () => void;
}

export function BoardAlerts(props: BoardAlertsProps): ReactElement | null {
  if (props.versionMismatch) {
    return (
      <div className="alert-banner alert-banner--warning" role="alert">
        <span className="alert-banner-message">{t(props.locale, "board.version_mismatch_banner")}</span>
      </div>
    );
  }
  const hasOfflineNotice = props.offlineDuration !== undefined && props.offlineDuration !== null;
  if (!hasOfflineNotice && props.activeError === null) return null;
  return (
    <>
      {hasOfflineNotice ? (
        <div className="offline-notice" role="status" aria-atomic="true" data-testid="offline-notice">
          <span className="offline-notice-dot" aria-hidden="true" />
          <span className="offline-notice-text">
            {t(props.locale, "board.offline_notice", { duration: props.offlineDuration })}
          </span>
        </div>
      ) : null}
      {props.activeError !== null ? (
        <div className="alert-banner alert-banner--error" role="alert" data-testid="error-banner">
          <span className="alert-banner-message">
            {formatBoardApiError(props.locale, props.activeError, {
              retryAfterSeconds: props.rateLimitRetrySeconds,
            })}
          </span>
          <button type="button" className="alert-dismiss-button" onClick={props.onDismissError}>
            {t(props.locale, "board.error_banner_dismiss")}
          </button>
        </div>
      ) : null}
    </>
  );
}

export interface BoardHeaderProps {
  readonly locale: Locale;
  readonly variant?: "topbar" | "sidebar";
  readonly isAuthenticated: boolean;
  readonly isDevicesOpen?: boolean;
  readonly connectionState: BoardConnectionState;
  readonly totalAgentCount: number;
  readonly waitingAgentCount: number;
  readonly onOpenDevices?: () => void;
  readonly onToggleLocale: () => void;
}

function BoardSummaryPills(props: {
  readonly locale: Locale;
  readonly totalAgentCount: number;
  readonly waitingAgentCount: number;
}): ReactElement {
  return (
    <div className="board-summary-pills" data-testid="board-summary">
      {props.waitingAgentCount > 0 ? (
        <span className="summary-pill summary-pill--waiting" data-testid="waiting-count">
          {t(props.locale, "board.summary_waiting", { count: props.waitingAgentCount })}
        </span>
      ) : null}
      <span className="summary-pill" data-testid="total-count">
        {t(props.locale, "board.summary_total", { count: props.totalAgentCount })}
      </span>
    </div>
  );
}

export function BoardHeader(props: BoardHeaderProps): ReactElement {
  const switchLabel =
    props.locale === "zh-CN"
      ? t(props.locale, "board.locale_switch_to_en")
      : t(props.locale, "board.locale_switch_to_zh");
  const isSidebar = props.variant === "sidebar";
  const showDevicesEntry = props.isAuthenticated && props.onOpenDevices !== undefined;

  return (
    <header className={`board-header${isSidebar ? " board-header--sidebar" : ""}`}>
      <div className="board-header-primary">
        <div className="board-header-brand">
          <span className="board-brand-mark" aria-hidden="true" />
          <h1 className="board-title">{t(props.locale, "board.app_title")}</h1>
          {props.isAuthenticated ? (
            <span
              className={`connection-pill connection-pill--${props.connectionState}`}
              data-testid="connection-status"
            >
              <span className="connection-dot" aria-hidden="true" />
              {formatConnectionLabel(props.locale, props.connectionState)}
            </span>
          ) : null}
        </div>
        <div className="board-header-actions">
          <div className="board-header-slot" data-slot="future-header-actions">
            {showDevicesEntry ? (
              <button
                type="button"
                className={`locale-button${props.isDevicesOpen === true ? " locale-button--active" : ""}`}
                data-testid="devices-open-button"
                aria-pressed={props.isDevicesOpen === true}
                onClick={props.onOpenDevices}
              >
                {t(props.locale, "board.devices_entry")}
              </button>
            ) : null}
          </div>
          <button
            type="button"
            className="locale-button"
            data-testid="locale-toggle"
            aria-label={t(props.locale, "board.locale_toggle_aria")}
            onClick={props.onToggleLocale}
          >
            {switchLabel}
          </button>
        </div>
      </div>
      {props.isAuthenticated ? (
        <BoardSummaryPills
          locale={props.locale}
          totalAgentCount={props.totalAgentCount}
          waitingAgentCount={props.waitingAgentCount}
        />
      ) : null}
    </header>
  );
}
