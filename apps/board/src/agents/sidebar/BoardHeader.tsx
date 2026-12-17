import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { ReactElement } from "react";
import type { BoardApiErrorCode } from "../../shared/api/api-client.ts";
import { formatBoardApiError } from "../state/labels.ts";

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
