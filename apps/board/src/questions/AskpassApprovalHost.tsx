import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactElement, type RefObject } from "react";
import { createPortal } from "react-dom";
import { mergeClassNames } from "../shared/shell/class-names.ts";
import { readWindowViewportState, subscribeWindowViewport } from "../shared/shell/visual-viewport-store.ts";
import {
  createAskpassCountdownClock,
  formatAskpassCommand,
  revealHiddenChars,
  useAskpassSubmission,
  type AskpassCountdownClock,
  type AskpassFailureReason,
  type AskpassHandlers,
  type AskpassPhase,
  type AskpassProgram,
  type TypingInterruption,
} from "./askpass-approval.ts";

interface AskpassApprovalRequest {
  readonly requestId: string;
  readonly program: AskpassProgram;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly reason: string;
  readonly terminalLabel: string | null;
  readonly prompt: string;
  readonly attempt: number;
  readonly requestedAt: string;
  readonly expiresAt: string;
}

interface AskpassNotice {
  readonly tone: "info" | "problem";
  readonly text: LocalizedText;
}

function formatFailure(locale: Locale, reason: AskpassFailureReason): LocalizedText {
  switch (reason) {
    case "expired": return t(locale, "questions.askpass_expired");
    case "rejected": return t(locale, "questions.askpass_already_rejected");
    case "cancelled": return t(locale, "questions.askpass_cancelled");
    case "approved": return t(locale, "questions.askpass_already_approved");
    case "unknown": return t(locale, "questions.askpass_gone");
    case "invalid_password": return t(locale, "questions.askpass_invalid_password");
    case "network": return t(locale, "questions.askpass_unconfirmed");
  }
}

function resolveNotice(locale: Locale, phase: AskpassPhase, expired: boolean, attempt: number): AskpassNotice | null {
  if (phase.kind === "submitting") return { tone: "info", text: t(locale, "questions.submitting") };
  if (phase.kind === "done") {
    return {
      tone: "info",
      text: phase.decision === "approved" ? t(locale, "questions.askpass_approved") : t(locale, "questions.askpass_rejected"),
    };
  }
  if (phase.kind === "closed") return { tone: "problem", text: formatFailure(locale, phase.reason) };
  if (expired) return { tone: "problem", text: formatFailure(locale, "expired") };
  if (phase.failure !== null) return { tone: "problem", text: formatFailure(locale, phase.failure) };
  return attempt > 1 ? { tone: "problem", text: t(locale, "questions.askpass_wrong_password") } : null;
}

function DetailRow(props: { readonly label: LocalizedText; readonly children: ReactElement }): ReactElement {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <dt className="text-compact leading-tight font-medium text-text-muted">{props.label}</dt>
      <dd className="m-0 min-w-0 text-caption leading-body wrap-anywhere whitespace-pre-wrap text-text-primary">{props.children}</dd>
    </div>
  );
}

/** bdo keeps right-to-left letters in typed order, so they cannot reshuffle a command or a path. */
function AskpassDetails(props: { readonly locale: Locale; readonly request: AskpassApprovalRequest }): ReactElement {
  const { locale, request } = props;
  return (
    <dl className="m-0 flex min-h-20 min-w-0 flex-col gap-3 overflow-y-auto overscroll-contain px-4 py-1" tabIndex={0}>
      <DetailRow label={t(locale, "questions.askpass_command_label")}>
        <bdo dir="ltr" className="block rounded-lg border border-solid border-border-subtle bg-terminal-bg px-3 py-2 font-mono text-terminal-fg">
          {t(locale, "questions.raw_text", { text: formatAskpassCommand(request.program, request.argv) })}
        </bdo>
      </DetailRow>
      <DetailRow label={t(locale, "questions.askpass_cwd_label")}>
        <bdo dir="ltr" className="font-mono">{t(locale, "questions.raw_text", { text: revealHiddenChars(request.cwd) })}</bdo>
      </DetailRow>
      <DetailRow label={t(locale, "questions.askpass_reason_label")}>
        <span>{t(locale, "questions.raw_text", { text: revealHiddenChars(request.reason) })}</span>
      </DetailRow>
      {request.terminalLabel !== null ? (
        <DetailRow label={t(locale, "questions.askpass_terminal_label")}>
          <span>{t(locale, "questions.raw_text", { text: revealHiddenChars(request.terminalLabel) })}</span>
        </DetailRow>
      ) : null}
    </dl>
  );
}

function AskpassControls(props: {
  readonly locale: Locale;
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly usable: boolean;
  readonly hasPassword: boolean;
  readonly notice: AskpassNotice | null;
  readonly onInput: () => void;
  readonly onReject: () => void;
}): ReactElement {
  const { locale, inputRef, usable, hasPassword, notice, onInput, onReject } = props;
  const inputId = useId();
  return (
    <div className="flex min-w-0 shrink-0 flex-col gap-2 px-4 pt-3 pb-4">
      <p
        role="status"
        className={mergeClassNames("m-0 text-caption leading-compact wrap-anywhere empty:hidden", notice?.tone === "problem" ? "text-danger-fg" : "text-text-secondary")}
      >
        {notice?.text}
      </p>
      <label htmlFor={inputId} className="text-compact leading-tight font-medium text-text-muted">
        {t(locale, "questions.askpass_password_label")}
      </label>
      <input
        ref={inputRef} id={inputId} type="password" autoComplete="current-password"
        disabled={!usable} onChange={onInput}
        className="min-h-11 w-full min-w-0 rounded-lg border border-solid border-border-strong bg-bg-subtle px-3 py-2 text-body leading-tight text-text-primary focus-visible:border-accent focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50"
      />
      <div className="flex min-w-0 items-stretch gap-2">
        <button
          type="button" disabled={!usable} onClick={onReject}
          className="inline-flex min-h-11 flex-1 cursor-pointer appearance-none items-center justify-center rounded-xl border border-solid border-border-subtle bg-bg-raised px-3 py-2 font-sans text-agent leading-tight font-medium text-text-primary hover:border-border-strong hover:bg-bg-raised-hover disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t(locale, "questions.askpass_reject_button")}
        </button>
        <button
          type="submit" disabled={!usable || !hasPassword}
          className="inline-flex min-h-11 flex-1 cursor-pointer appearance-none items-center justify-center rounded-xl border-0 bg-text-primary px-3 py-2 font-sans text-agent leading-tight font-semibold text-text-on-accent hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t(locale, "questions.askpass_approve_button")}
        </button>
      </div>
    </div>
  );
}

interface AskpassApprovalCardProps extends AskpassHandlers {
  readonly locale: Locale;
  readonly request: AskpassApprovalRequest;
  readonly waitingBehind: number;
  readonly clock: AskpassCountdownClock;
  readonly keyboardOpen: boolean;
  readonly interruptionRef: RefObject<TypingInterruption>;
}

/** Mount with key={requestId}: a new request must start from an empty password box and no leftover result. */
function AskpassApprovalCard(props: AskpassApprovalCardProps): ReactElement {
  const { locale, request, waitingBehind, clock } = props;
  const titleId = useId();
  const secondsLeft = useSyncExternalStore(clock.subscribe, () => clock.secondsUntil(request.expiresAt));
  const inputRef = useRef<HTMLInputElement | null>(null);
  const { phase, hasPassword, noteInput, approve, reject } = useAskpassSubmission(request.requestId, props, inputRef, props.interruptionRef);
  const expired = secondsLeft <= 0;
  const usable = phase.kind === "open" && !expired;

  return (
    <div
      role="dialog" aria-labelledby={titleId}
      className={mergeClassNames(
        "pointer-events-auto flex max-h-full w-full max-w-full min-w-0 flex-col overflow-y-auto overscroll-contain rounded-t-xl border border-b-0 border-solid border-border-strong bg-bg-surface text-text-primary shadow-card lg:max-w-xl lg:rounded-xl lg:border-b lg:pb-0",
        props.keyboardOpen ? null : "pb-(--space-safe-bottom)",
      )}
    >
      <form
        className="m-0 flex min-h-0 min-w-0 flex-col"
        onSubmit={(event) => {
          event.preventDefault();
          if (usable) approve();
        }}
      >
        <div className="flex min-w-0 shrink-0 flex-col gap-1 px-4 pt-4 pb-2">
          <h2 id={titleId} className="m-0 text-project leading-tight font-semibold">{t(locale, "questions.askpass_title")}</h2>
          <div className="flex min-w-0 flex-wrap gap-x-3 text-caption leading-compact text-text-secondary">
            <span role="timer" aria-live="off">{t(locale, "questions.askpass_seconds_left", { seconds: secondsLeft })}</span>
            {waitingBehind > 0 ? <span>{t(locale, "questions.askpass_waiting_behind", { count: waitingBehind })}</span> : null}
          </div>
        </div>
        <AskpassDetails locale={locale} request={request} />
        <AskpassControls
          locale={locale} inputRef={inputRef} usable={usable} hasPassword={hasPassword} onInput={noteInput} onReject={reject}
          notice={resolveNotice(locale, phase, expired, request.attempt)}
        />
      </form>
    </div>
  );
}

export interface AskpassApprovalHostProps extends AskpassHandlers {
  readonly locale: Locale;
  /** Longest-waiting first; only the first one is shown. */
  readonly requests: readonly AskpassApprovalRequest[];
  readonly serverTime: string;
}

const readVisibleHeight = (): number | null => readWindowViewportState()?.heightPx ?? null;
const readVisibleTop = (): number => readWindowViewportState()?.offsetTopPx ?? 0;
const readKeyboardOpen = (): boolean => readWindowViewportState()?.keyboardOpen ?? false;

/**
 * Shows password requests over whatever page is open. The card is deliberately not modal: it must not pull focus
 * from a box someone is typing in, so it has no focus trap or backdrop, and Escape neither approves nor rejects.
 */
export function AskpassApprovalHost(props: AskpassApprovalHostProps): ReactElement {
  const { locale, requests, serverTime } = props;
  const [clock] = useState(() => createAskpassCountdownClock(serverTime));
  const interruptionRef = useRef<TypingInterruption>(null);
  const visibleHeight = useSyncExternalStore(subscribeWindowViewport, readVisibleHeight);
  const visibleTop = useSyncExternalStore(subscribeWindowViewport, readVisibleTop);
  const keyboardOpen = useSyncExternalStore(subscribeWindowViewport, readKeyboardOpen);
  useLayoutEffect(() => { clock.sync(serverTime); }, [clock, serverTime]);

  const current = requests[0];
  return (
    <>
      <span role="status" className="sr-only">
        {current === undefined ? null : t(locale, "questions.askpass_announcement", { reason: revealHiddenChars(current.reason) })}
      </span>
      {current === undefined ? null : createPortal(
        <div
          className="pointer-events-none fixed inset-0 z-60 flex items-end justify-center pt-(--space-safe-top) lg:items-center lg:p-6"
          style={visibleHeight === null ? undefined : { top: visibleTop, bottom: "auto", height: visibleHeight }}
        >
          <AskpassApprovalCard
            key={current.requestId} locale={locale} request={current} waitingBehind={requests.length - 1}
            clock={clock} keyboardOpen={keyboardOpen} interruptionRef={interruptionRef}
            onApprove={props.onApprove} onReject={props.onReject}
          />
        </div>,
        document.body,
      )}
    </>
  );
}
