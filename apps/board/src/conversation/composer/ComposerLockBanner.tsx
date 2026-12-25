import {
  hasUnscrubbedHomePath,
  isAgentMachineReachable,
  isInternalMachineCodeLabel,
  type AgentSummary,
  type PendingQuestion,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import type { ComposerImageItem } from "./image-attachments.ts";

export type ComposerLockKind =
  | "login"
  | "waiting"
  | "error"
  | "unreachable"
  | "unreported"
  | "previous_session";

export interface ComposerLockInfo {
  readonly kind: ComposerLockKind;
  readonly reason: LocalizedText | null;
  readonly detail: LocalizedText | null;
  readonly showTerminalShortcut: boolean;
  readonly showCurrentSessionShortcut: boolean;
}

const LOGIN_UNSAFE_REASON_PATTERN =
  /\b[a-z][a-z0-9+.-]{1,15}:\/\/|(?:^|[^a-z0-9])(?:[a-z0-9]*[_-])?(?:token|code|secret|state|nonce)=[^\s&]+/iu;

function sanitizeLoginDetailText(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const cleaned = raw.replace(/\s+/gu, " ").trim();
  if (cleaned.length === 0) return null;
  if (LOGIN_UNSAFE_REASON_PATTERN.test(cleaned) || hasUnscrubbedHomePath(cleaned)) return null;
  return cleaned;
}

function resolveLoginRawDetail(
  agent: AgentSummary,
  loginQuestion: PendingQuestion | null,
): string | null {
  if (loginQuestion?.login?.scope === "machine") {
    return sanitizeLoginDetailText(loginQuestion.login.reason);
  }
  const questionReason = sanitizeLoginDetailText(loginQuestion?.login?.reason);
  if (questionReason !== null) {
    return questionReason;
  }
  if (agent.status === "waiting" && agent.waitingKind === "login") {
    return sanitizeLoginDetailText(agent.activity);
  }
  return null;
}

function resolveReadableMachineLabel(
  ...candidates: readonly (string | null | undefined)[]
): string | null {
  for (const raw of candidates) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed.length > 0 && !isInternalMachineCodeLabel(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

function buildLoginLockInfo(
  locale: Locale,
  agent: AgentSummary,
  loginQuestion: PendingQuestion | null,
): ComposerLockInfo {
  const isMachineScope = loginQuestion?.login?.scope === "machine";
  const machine = isMachineScope
    ? resolveReadableMachineLabel(
        loginQuestion.machineLabel,
        loginQuestion.machineCode === agent.machineCode ? agent.machineLabel : null,
      )
    : resolveReadableMachineLabel(loginQuestion?.machineLabel, agent.machineLabel);
  const reason = isMachineScope
    ? machine !== null
      ? t(locale, "questions.login_machine_notice", { machine })
      : t(locale, "questions.login_machine_notice_unknown_machine")
    : machine !== null
      ? t(locale, "questions.login_agent_notice", { machine })
      : t(locale, "questions.login_agent_notice_unknown_machine");
  const rawDetail = resolveLoginRawDetail(agent, loginQuestion);
  return {
    kind: "login",
    reason,
    detail: rawDetail !== null ? t(locale, "conversation.raw_text", { text: rawDetail }) : null,
    showTerminalShortcut: true,
    showCurrentSessionShortcut: false,
  };
}

function buildWaitingOrUnreportedLockInfo(
  locale: Locale,
  agent: AgentSummary,
  postDenyUnlock: boolean,
): ComposerLockInfo | null {
  if (agent.status === "waiting") {
    if (postDenyUnlock && agent.waitingKind === "approval") return null;
    const detail = agent.activity !== null && agent.activity.length > 0
      ? t(locale, "conversation.raw_text", { text: agent.activity }) : null;
    const reason = agent.waitingKind === "approval"
      ? t(locale, "board.status_waiting_approval")
      : t(locale, "board.status_waiting_answer");
    return { kind: "waiting", reason, detail, showTerminalShortcut: true, showCurrentSessionShortcut: false };
  }
  if (agent.status === "unreported") {
    return {
      kind: "unreported", reason: t(locale, "conversation.lock_unreported"),
      detail: null, showTerminalShortcut: false, showCurrentSessionShortcut: false,
    };
  }
  return null;
}

export function getComposerLockInfo(
  locale: Locale,
  agent: AgentSummary | null,
  viewingPreviousSession: boolean,
  postDenyUnlock = false,
  loginQuestion: PendingQuestion | null = null,
): ComposerLockInfo | null {
  if (viewingPreviousSession) {
    return {
      kind: "previous_session", reason: null,
      detail: null, showTerminalShortcut: false, showCurrentSessionShortcut: true,
    };
  }
  if (agent === null || agent.status === "error") {
    const isQuotaExhausted = agent?.anomaly?.kind === "quota_exhausted" || agent?.activity === "quota_exhausted";
    return {
      kind: "error",
      reason: isQuotaExhausted ? t(locale, "board.anomaly_quota_exhausted") : t(locale, "conversation.agent_exited_notice"),
      detail: null, showTerminalShortcut: false, showCurrentSessionShortcut: false,
    };
  }
  if (!isAgentMachineReachable(agent)) {
    return {
      kind: "unreachable", reason: t(locale, "board.machine_unreachable"),
      detail: null, showTerminalShortcut: false, showCurrentSessionShortcut: false,
    };
  }
  if (loginQuestion !== null || (agent.status === "waiting" && agent.waitingKind === "login")) {
    return buildLoginLockInfo(locale, agent, loginQuestion);
  }
  return buildWaitingOrUnreportedLockInfo(locale, agent, postDenyUnlock);
}

function LockLeadingMark(props: { readonly kind: ComposerLockKind }): ReactElement {
  switch (props.kind) {
    case "login":
    case "waiting":
      return <span aria-hidden="true" className="mt-1.5 size-2 shrink-0 rounded-full bg-status-waiting-fg" />;
    case "error":
      return <span aria-hidden="true" className="mt-1.5 size-2 shrink-0 rounded-full bg-status-error-fg" />;
    case "unreported":
      return <span aria-hidden="true" className="mt-1.5 size-2 shrink-0 rounded-full border border-solid border-status-unreported-fg" />;
    case "unreachable":
      return (
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className="mt-0.5 size-4 shrink-0 text-text-muted">
          <path d="M2 8.82a15 15 0 0 1 20 0M5 12.86a10 10 0 0 1 14 0M8.5 16.43a5 5 0 0 1 7 0M2 2l20 20" />
        </svg>
      );
    case "previous_session":
      return (
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className="mt-0.5 size-4 shrink-0 text-text-muted">
          <circle cx="12" cy="12" r="9" />
          <polyline points="12 7 12 12 15.5 14" />
        </svg>
      );
  }
}

function LockTerminalGlyph(): ReactElement {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className="shrink-0" aria-hidden="true">
      <path d="M5 4h14a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3zm1 6 4 3-4 3m6 0h5" />
    </svg>
  );
}

export function ComposerLockBanner(props: {
  readonly locale: Locale;
  readonly lockInfo: ComposerLockInfo;
  readonly onBackToCurrentSession: () => void;
  readonly onOpenTerminalFallback: () => void;
}): ReactElement {
  const { locale, lockInfo } = props;
  const hasAction = lockInfo.showCurrentSessionShortcut || lockInfo.showTerminalShortcut;
  const isMuted = lockInfo.kind === "unreachable" || lockInfo.kind === "previous_session" || lockInfo.kind === "unreported";

  return (
    <div
      className={mergeClassNames(
        "flex w-full min-w-0 rounded-composer border border-solid border-border-subtle bg-bg-surface px-4 py-3",
        hasAction ? "flex-col gap-3" : "min-h-(--size-composer-btn) items-center",
      )}
      data-testid="composer-lock-banner" role="status"
    >
      {lockInfo.reason !== null || lockInfo.detail !== null ? (
        <div className="flex w-full min-w-0 flex-1 items-start gap-2">
          <LockLeadingMark kind={lockInfo.kind} />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            {lockInfo.reason !== null ? (
              <p className={mergeClassNames("m-0 text-caption leading-body wrap-anywhere", isMuted ? "text-text-muted" : "text-text-secondary")}>
                {lockInfo.reason}
              </p>
            ) : null}
            {lockInfo.detail !== null ? (
              <p className="m-0 font-mono text-caption leading-tight wrap-anywhere text-text-muted">{lockInfo.detail}</p>
            ) : null}
          </div>
        </div>
      ) : null}
      {lockInfo.showCurrentSessionShortcut ? (
        <button
          type="button" data-testid="back-to-current-session-button" onClick={props.onBackToCurrentSession}
          className="inline-flex min-h-11 w-full cursor-pointer appearance-none items-center justify-center gap-1.5 rounded-xl border-0 bg-text-primary px-3 py-1.5 font-sans text-caption leading-tight font-semibold whitespace-nowrap text-text-on-accent transition-opacity hover:opacity-90 lg:min-h-9"
        >
          {t(locale, "conversation.back_to_current_session")}
        </button>
      ) : null}
      {lockInfo.showTerminalShortcut ? (
        <button
          type="button" onClick={props.onOpenTerminalFallback}
          className="inline-flex min-h-11 w-full cursor-pointer appearance-none items-center justify-center gap-1.5 rounded-xl border border-solid border-border-subtle bg-bg-raised px-3 py-1.5 font-sans text-caption leading-tight font-medium whitespace-nowrap text-text-primary transition-colors hover:border-border-strong hover:bg-bg-raised-hover lg:min-h-9"
        >
          <LockTerminalGlyph />
          <span>{t(locale, "conversation.view_terminal_screen")}</span>
        </button>
      ) : null}
    </div>
  );
}

function RemoveChipIcon(): ReactElement {
  return (
    <svg aria-hidden="true" viewBox="0 0 12 12" fill="none" className="size-3 shrink-0">
      <path d="M2.5 2.5L9.5 9.5M9.5 2.5L2.5 9.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function ComposerImageChip(props: {
  readonly locale: Locale; readonly item: ComposerImageItem; readonly disabled: boolean;
  readonly canRetry: boolean; readonly onRetry: (localId: string) => void; readonly onRemove: (localId: string) => void;
}): ReactElement {
  const { locale, item } = props;
  const isError = item.status === "error";
  return (
    <div
      className={mergeClassNames(
        "inline-flex max-w-64 min-w-0 items-center gap-1.5 rounded-md border px-2 py-1 text-caption leading-tight",
        isError ? "border-danger-border bg-danger-bg text-danger-fg" : "border-border-subtle bg-bg-subtle text-text-primary",
      )}
      data-testid={`composer-image-${item.localId}`}
    >
      {item.previewDataUrl !== null ? (
        <img src={item.previewDataUrl} alt={t(locale, "conversation.composer_image_alt", { name: item.name })} className="size-7 shrink-0 rounded-sm object-cover" />
      ) : null}
      <span className="min-w-0 truncate">
        {item.status === "uploading"
          ? t(locale, "conversation.composer_image_uploading")
          : isError ? t(locale, "conversation.composer_image_failed") : t(locale, "conversation.raw_text", { text: item.name })}
      </span>
      {isError ? (
        <button
          type="button" data-testid={`composer-image-retry-${item.localId}`} disabled={!props.canRetry}
          aria-label={t(locale, "conversation.composer_retry_image_aria", { name: item.name })}
          className="shrink-0 cursor-pointer rounded-md border border-danger-border bg-bg-surface px-1.5 py-0.5 text-caption leading-tight font-semibold text-danger-fg hover:bg-danger-bg disabled:cursor-not-allowed disabled:opacity-55"
          onClick={() => { props.onRetry(item.localId); }}
        >
          {t(locale, "conversation.composer_retry_upload")}
        </button>
      ) : null}
      <button
        type="button" disabled={props.disabled} aria-label={t(locale, "conversation.composer_remove_image_aria", { name: item.name })}
        className="inline-flex shrink-0 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent p-0.5 text-current hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-45"
        onClick={() => { props.onRemove(item.localId); }}
      >
        <RemoveChipIcon />
      </button>
    </div>
  );
}

export function ComposerImageStrip(props: {
  readonly locale: Locale; readonly images: readonly ComposerImageItem[]; readonly disabled: boolean;
  readonly canRetry: boolean; readonly onRetry: (localId: string) => void; readonly onRemove: (localId: string) => void;
}): ReactElement | null {
  if (props.images.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 select-none" data-testid="composer-image-strip">
      {props.images.map((item) => (
        <ComposerImageChip
          key={item.localId} locale={props.locale} item={item} disabled={props.disabled}
          canRetry={props.canRetry} onRetry={props.onRetry} onRemove={props.onRemove}
        />
      ))}
    </div>
  );
}
