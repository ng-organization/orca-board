import { isAgentMachineReachable, type AgentSummary } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import type { ComposerImageItem } from "./image-attachments.ts";

export interface ComposerLockInfo {
  readonly reason: LocalizedText;
  readonly detail: LocalizedText | null;
  readonly showTerminalShortcut: boolean;
  readonly showCurrentSessionShortcut: boolean;
}

const LOCK_SHORTCUT_BUTTON_CLASS =
  "cursor-pointer appearance-none rounded-md border border-border-subtle bg-bg-raised px-2 py-1 text-caption leading-tight font-medium whitespace-nowrap text-text-primary hover:border-border-strong hover:bg-bg-raised-hover disabled:cursor-not-allowed disabled:opacity-50";

function RemoveChipIcon(): ReactElement {
  return (
    <svg aria-hidden="true" viewBox="0 0 12 12" fill="none" className="size-3 shrink-0">
      <path d="M2.5 2.5L9.5 9.5M9.5 2.5L2.5 9.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function getWaitingLockReason(
  locale: Locale,
  kind: "approval" | "answer" | "login",
): LocalizedText {
  if (kind === "approval") return t(locale, "conversation.lock_waiting_approval");
  if (kind === "answer") return t(locale, "conversation.lock_waiting_answer");
  return t(locale, "conversation.lock_waiting_login");
}

export function getComposerLockInfo(
  locale: Locale,
  agent: AgentSummary | null,
  viewingPreviousSession: boolean,
  postDenyUnlock = false,
): ComposerLockInfo | null {
  if (viewingPreviousSession) {
    return {
      reason: t(locale, "conversation.lock_previous_session"),
      detail: null,
      showTerminalShortcut: false,
      showCurrentSessionShortcut: true,
    };
  }
  if (agent === null || agent.status === "error") {
    return {
      reason: t(locale, "conversation.lock_error"),
      detail: null,
      showTerminalShortcut: false,
      showCurrentSessionShortcut: false,
    };
  }
  if (!isAgentMachineReachable(agent)) {
    return {
      reason: t(locale, "conversation.lock_unreachable"),
      detail: null,
      showTerminalShortcut: false,
      showCurrentSessionShortcut: false,
    };
  }
  if (agent.status === "waiting") {
    if (postDenyUnlock && agent.waitingKind === "approval") {
      return null;
    }
    const detail =
      agent.activity !== null && agent.activity.length > 0
        ? t(locale, "conversation.raw_text", { text: agent.activity })
        : null;
    return {
      reason: getWaitingLockReason(locale, agent.waitingKind),
      detail,
      showTerminalShortcut: true,
      showCurrentSessionShortcut: false,
    };
  }
  if (agent.status === "unreported") {
    return {
      reason: t(locale, "conversation.lock_unreported"),
      detail: null,
      showTerminalShortcut: true,
      showCurrentSessionShortcut: false,
    };
  }
  return null;
}

export function ComposerLockBanner(props: {
  readonly locale: Locale;
  readonly lockInfo: ComposerLockInfo;
  readonly onBackToCurrentSession: () => void;
  readonly onOpenTerminalFallback: () => void;
}): ReactElement {
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning-border bg-status-waiting-bg px-3 py-2 text-caption leading-body text-status-waiting-fg"
      data-testid="composer-lock-banner"
      role="status"
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <p className="m-0 wrap-anywhere">{props.lockInfo.reason}</p>
        {props.lockInfo.detail !== null ? (
          <p className="m-0 font-mono text-caption leading-tight wrap-anywhere">{props.lockInfo.detail}</p>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {props.lockInfo.showCurrentSessionShortcut ? (
          <button
            type="button"
            data-testid="back-to-current-session-button"
            className={LOCK_SHORTCUT_BUTTON_CLASS}
            onClick={props.onBackToCurrentSession}
          >
            {t(props.locale, "conversation.back_to_current_session")}
          </button>
        ) : null}
        {props.lockInfo.showTerminalShortcut ? (
          <button
            type="button"
            className={LOCK_SHORTCUT_BUTTON_CLASS}
            onClick={props.onOpenTerminalFallback}
          >
            {t(props.locale, "conversation.view_terminal_screen")}
          </button>
        ) : null}
      </div>
    </div>
  );
}

function ComposerImageChip(props: {
  readonly locale: Locale;
  readonly item: ComposerImageItem;
  readonly disabled: boolean;
  readonly canRetry: boolean;
  readonly onRetry: (localId: string) => void;
  readonly onRemove: (localId: string) => void;
}): ReactElement {
  const { locale, item } = props;
  const isError = item.status === "error";
  return (
    <div
      className={mergeClassNames(
        "inline-flex max-w-64 min-w-0 items-center gap-1.5 rounded-md border px-2 py-1 text-caption leading-tight",
        isError
          ? "border-danger-border bg-danger-bg text-danger-fg"
          : "border-border-subtle bg-bg-subtle text-text-primary",
      )}
      data-testid={`composer-image-${item.localId}`}
    >
      {item.previewDataUrl !== null ? (
        <img
          src={item.previewDataUrl}
          alt={t(locale, "conversation.composer_image_alt", { name: item.name })}
          className="size-7 shrink-0 rounded-sm object-cover"
        />
      ) : null}
      <span className="min-w-0 truncate">
        {item.status === "uploading"
          ? t(locale, "conversation.composer_image_uploading")
          : isError
            ? t(locale, "conversation.composer_image_failed")
            : t(locale, "conversation.raw_text", { text: item.name })}
      </span>
      {isError ? (
        <button
          type="button"
          className="shrink-0 cursor-pointer rounded-md border border-danger-border bg-bg-surface px-1.5 py-0.5 text-caption leading-tight font-semibold text-danger-fg hover:bg-danger-bg disabled:cursor-not-allowed disabled:opacity-55"
          data-testid={`composer-image-retry-${item.localId}`}
          disabled={!props.canRetry}
          aria-label={t(locale, "conversation.composer_retry_image_aria", { name: item.name })}
          onClick={() => { props.onRetry(item.localId); }}
        >
          {t(locale, "conversation.composer_retry_upload")}
        </button>
      ) : null}
      <button
        type="button"
        className="inline-flex shrink-0 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent p-0.5 text-current hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-45"
        disabled={props.disabled}
        aria-label={t(locale, "conversation.composer_remove_image_aria", { name: item.name })}
        onClick={() => { props.onRemove(item.localId); }}
      >
        <RemoveChipIcon />
      </button>
    </div>
  );
}

export function ComposerImageStrip(props: {
  readonly locale: Locale;
  readonly images: readonly ComposerImageItem[];
  readonly disabled: boolean;
  readonly canRetry: boolean;
  readonly onRetry: (localId: string) => void;
  readonly onRemove: (localId: string) => void;
}): ReactElement | null {
  if (props.images.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="composer-image-strip">
      {props.images.map((item) => (
        <ComposerImageChip
          key={item.localId}
          locale={props.locale}
          item={item}
          disabled={props.disabled}
          canRetry={props.canRetry}
          onRetry={props.onRetry}
          onRemove={props.onRemove}
        />
      ))}
    </div>
  );
}
