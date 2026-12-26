import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { useEffect, useState, type ReactElement } from "react";
import type { BoardApiErrorCode, InternalErrorDetail } from "../../shared/api/api-client.ts";
import { DetailedErrorAlert } from "../../shared/errors/DetailedErrorAlert.tsx";
import {
  FOREGROUND_RECONNECT_QUIET_MS,
  isDocumentHidden,
  subscribeDocumentVisibility,
  subscribeForegroundReturn,
} from "../../shared/api/foreground-wake.ts";
import { useOfflineNoticeShowsTailscaleHint } from "../../shared/shell/tailscale-hint-context.ts";
import type { BoardStore } from "../state/board-store.ts";
import { formatBoardApiError } from "../state/labels.ts";

export interface BoardAlertsProps {
  readonly locale: Locale;
  readonly versionMismatch: boolean;
  readonly versionMismatchStatus?: "reloading" | "held_by_draft" | "reload_blocked" | undefined;
  readonly onReloadForVersionMismatch?: (() => void) | undefined;
  readonly isOffline: boolean;
  readonly isHostUnreachable?: boolean | undefined;
  readonly activeError: BoardApiErrorCode | null;
  readonly activeErrorDetail?: InternalErrorDetail | null | undefined;
  readonly rateLimitRetrySeconds?: number | null | undefined;
  readonly updateAvailable?: boolean | undefined;
  readonly onReloadForUpdate?: (() => void) | undefined;
  readonly onDismissError: () => void;
}

export function useForegroundQuietWindow(params: {
  readonly sessionKey: string | null;
  readonly boardStore: BoardStore;
}): boolean {
  const [quietSessionKey, setQuietSessionKey] = useState<string | null>(null);
  const { boardStore, sessionKey } = params;

  useEffect(() => {
    if (sessionKey === null) {
      return;
    }
    let timer: ReturnType<typeof globalThis.setTimeout> | null = null;
    const clearTimer = (): void => {
      if (timer !== null) {
        globalThis.clearTimeout(timer);
        timer = null;
      }
    };
    let sawHidden = isDocumentHidden();
    let prevConnected = boardStore.getSnapshot().connectionState === "connected";
    const unsubVis = subscribeDocumentVisibility((hidden) => {
      if (hidden) {
        sawHidden = true;
      }
    });
    const unsubStore = boardStore.subscribe(() => {
      const nowConnected = boardStore.getSnapshot().connectionState === "connected";
      if (!prevConnected && nowConnected) {
        clearTimer();
        setQuietSessionKey(null);
      }
      prevConnected = nowConnected;
    });
    const unsubForeground = subscribeForegroundReturn(() => {
      const isConnected = boardStore.getSnapshot().connectionState === "connected";
      const shouldQuiet = sawHidden || !isConnected;
      sawHidden = false;
      if (!shouldQuiet) {
        return;
      }
      clearTimer();
      setQuietSessionKey(sessionKey);
      timer = globalThis.setTimeout(() => {
        timer = null;
        setQuietSessionKey(null);
      }, FOREGROUND_RECONNECT_QUIET_MS);
    });
    return () => {
      unsubForeground();
      unsubVis();
      unsubStore();
      clearTimer();
    };
  }, [boardStore, sessionKey]);

  return sessionKey !== null && quietSessionKey === sessionKey;
}

export function resolveVisibleBoardAlerts(params: {
  readonly isAuthenticated: boolean;
  readonly disconnectedSinceMs: number | null;
  readonly isForegroundQuiet: boolean;
  readonly bannerError: BoardApiErrorCode | null;
  readonly bannerErrorDetail?: InternalErrorDetail | null | undefined;
  readonly storeError: BoardApiErrorCode | null;
  readonly storeErrorDetail?: InternalErrorDetail | null | undefined;
}): {
  readonly showOfflineNotice: boolean;
  readonly rawActiveError: BoardApiErrorCode | null;
  readonly authenticatedError: BoardApiErrorCode | null;
  readonly authenticatedErrorDetail: InternalErrorDetail | null;
} {
  const hasDisconnectedNotice = params.disconnectedSinceMs !== null;
  const quiet = params.isAuthenticated && params.isForegroundQuiet;
  const showOfflineNotice = hasDisconnectedNotice && !quiet;
  const visibleStoreError =
    hasDisconnectedNotice || quiet ? null : params.storeError;
  const visibleStoreDetail =
    visibleStoreError === null ? null : (params.storeErrorDetail ?? null);
  const rawActiveError = params.bannerError ?? visibleStoreError;
  const rawActiveDetail =
    params.bannerError !== null ? (params.bannerErrorDetail ?? null) : visibleStoreDetail;
  return {
    showOfflineNotice,
    rawActiveError,
    authenticatedError: params.isAuthenticated ? rawActiveError : null,
    authenticatedErrorDetail: params.isAuthenticated ? rawActiveDetail : null,
  };
}

const WARNING_SLIM_BANNER_CLASS =
  "flex w-full max-w-full min-w-0 shrink-0 items-center justify-center gap-2 border-b border-warning-border bg-status-waiting-bg px-4 py-1.5 text-caption leading-tight font-medium text-status-waiting-fg";

const UPDATE_SLIM_BANNER_CLASS =
  "flex w-full max-w-full min-w-0 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-warning-border bg-status-waiting-bg px-3 py-2 text-caption leading-tight font-medium text-status-waiting-fg";

const UPDATE_RELOAD_BUTTON_CLASS =
  "min-h-9 shrink-0 cursor-pointer rounded-md border border-warning-border bg-bg-surface px-3 py-1.5 text-caption leading-tight font-semibold whitespace-nowrap text-status-waiting-fg transition-colors hover:bg-bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent";

const ERROR_SLIM_BANNER_CLASS =
  "flex w-full max-w-full min-w-0 shrink-0 items-center justify-between gap-3 border-b border-danger-border bg-danger-bg px-3 py-2 text-caption leading-body text-danger-fg";

function OfflineSpinnerIcon(): ReactElement {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 12 12"
      fill="none"
      className="size-3 shrink-0 animate-spin motion-reduce:animate-none"
    >
      <circle cx="6" cy="6" r="4.25" stroke="currentColor" strokeOpacity="0.28" strokeWidth="1.75" />
      <path d="M6 1.75A4.25 4.25 0 0 1 10.25 6" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
    </svg>
  );
}

function ErrorAlertIcon(): ReactElement {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="size-4 shrink-0"
    >
      <circle cx="12" cy="12" r="10" />
      <line x1="12" y1="8" x2="12" y2="12" />
      <line x1="12" y1="16" x2="12.01" y2="16" />
    </svg>
  );
}

function formatOfflineNoticeText(locale: Locale, isHostUnreachable: boolean): LocalizedText {
  const notice = t(locale, "board.offline_notice");
  if (!isHostUnreachable) return notice;
  return t(locale, "board.offline_notice_unreachable", {
    notice,
    hint: t(locale, "shell_recovery.unreachable_tailscale_hint"),
  });
}

export function doesOfflineNoticeShowTailscaleHint(params: {
  readonly versionMismatch: boolean;
  readonly isOffline: boolean;
  readonly isHostUnreachable?: boolean | undefined;
}): boolean {
  return !params.versionMismatch && params.isOffline && params.isHostUnreachable === true;
}

const DISMISS_BUTTON_CLASS =
  "inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-md border border-danger-border bg-transparent px-2 py-1 text-caption leading-tight font-medium whitespace-nowrap text-danger-fg transition-colors hover:bg-bg-surface focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent lg:min-h-0 lg:min-w-0";

function BoardErrorBanner(props: {
  readonly locale: Locale;
  readonly activeError: BoardApiErrorCode;
  readonly activeErrorDetail: InternalErrorDetail | null;
  readonly rateLimitRetrySeconds?: number | null | undefined;
  readonly isHostUnreachable?: boolean | undefined;
  readonly suppressTailscaleHint: boolean;
  readonly onDismissError: () => void;
}): ReactElement {
  const dismissBtn = (
    <button type="button" onClick={props.onDismissError} className={DISMISS_BUTTON_CLASS}>
      {t(props.locale, "board.error_banner_dismiss")}
    </button>
  );
  if (props.activeError === "INTERNAL_ERROR" && props.activeErrorDetail !== null) {
    return (
      <DetailedErrorAlert
        locale={props.locale}
        detail={props.activeErrorDetail}
        variant="banner"
        testId="error-banner"
        trailingAction={dismissBtn}
      />
    );
  }
  return (
    <div className={ERROR_SLIM_BANNER_CLASS} role="alert" data-testid="error-banner">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <ErrorAlertIcon />
        <span className="min-w-0 wrap-anywhere">
          {formatBoardApiError(props.locale, props.activeError, {
            retryAfterSeconds: props.rateLimitRetrySeconds,
            isHostUnreachable: props.isHostUnreachable,
            suppressTailscaleHint: props.suppressTailscaleHint,
          })}
        </span>
      </div>
      {dismissBtn}
    </div>
  );
}

export function BoardAlerts(props: BoardAlertsProps): ReactElement | null {
  const offlineNoticeShowsHint = doesOfflineNoticeShowTailscaleHint(props);
  const suppressFromContext = useOfflineNoticeShowsTailscaleHint();
  if (props.versionMismatch) {
    if (props.versionMismatchStatus === "held_by_draft" || props.versionMismatchStatus === "reload_blocked") {
      const copyKey = props.versionMismatchStatus === "held_by_draft"
        ? "board.version_mismatch_hold_banner"
        : "board.version_mismatch_blocked_banner";
      return (
        <div className={UPDATE_SLIM_BANNER_CLASS} role="alert" data-testid="version-mismatch-banner">
          <span className="min-w-0 flex-1 wrap-anywhere">{t(props.locale, copyKey)}</span>
          <button type="button" onClick={props.onReloadForVersionMismatch} className={UPDATE_RELOAD_BUTTON_CLASS}>
            {t(props.locale, "board.update_available_action")}
          </button>
        </div>
      );
    }
    return (
      <div className={WARNING_SLIM_BANNER_CLASS} role="alert">
        <span className="min-w-0 wrap-anywhere">{t(props.locale, "board.version_mismatch_banner")}</span>
      </div>
    );
  }
  const showUpdateBanner = props.updateAvailable === true;
  if (!showUpdateBanner && !props.isOffline && props.activeError === null) return null;
  return (
    <>
      {showUpdateBanner ? (
        <div className={UPDATE_SLIM_BANNER_CLASS} role="status" aria-atomic="true" data-testid="update-available-banner">
          <span className="min-w-0 flex-1 wrap-anywhere">{t(props.locale, "board.update_available_banner")}</span>
          <button type="button" onClick={props.onReloadForUpdate} className={UPDATE_RELOAD_BUTTON_CLASS}>
            {t(props.locale, "board.update_available_action")}
          </button>
        </div>
      ) : null}
      {props.isOffline ? (
        <div className={WARNING_SLIM_BANNER_CLASS} role="status" aria-atomic="true" data-testid="offline-notice">
          <OfflineSpinnerIcon />
          <span className="min-w-0 wrap-anywhere">
            {formatOfflineNoticeText(props.locale, props.isHostUnreachable === true)}
          </span>
        </div>
      ) : null}
      {props.activeError !== null ? (
        <BoardErrorBanner
          locale={props.locale}
          activeError={props.activeError}
          activeErrorDetail={props.activeErrorDetail ?? null}
          rateLimitRetrySeconds={props.rateLimitRetrySeconds}
          isHostUnreachable={props.isHostUnreachable}
          suppressTailscaleHint={offlineNoticeShowsHint || suppressFromContext}
          onDismissError={props.onDismissError}
        />
      ) : null}
    </>
  );
}
