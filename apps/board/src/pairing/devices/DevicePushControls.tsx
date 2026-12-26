import type { DeviceId, DevicePushStatus } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";

export type DeviceTestPushState =
  | { readonly status: "sending" }
  | { readonly status: "sent" }
  | { readonly status: "failed"; readonly expired: boolean };

export interface DevicePushControlsProps {
  readonly locale: Locale;
  readonly deviceId: DeviceId;
  readonly push: DevicePushStatus;
  readonly testPushState: DeviceTestPushState | undefined;
  readonly onSendTestPush: (deviceId: DeviceId) => void;
}

type PushDisplayState = "reenable" | "enabled" | "disabled";

function resolvePushDisplayState(push: DevicePushStatus): PushDisplayState {
  if (
    push.needsReenableAlert ||
    push.lastPushStatus === "expired" ||
    (push.subscribed && !push.vapidPublicKeyMatches)
  ) {
    return "reenable";
  }
  return push.subscribed ? "enabled" : "disabled";
}

function formatPushStatusText(locale: Locale, state: PushDisplayState): LocalizedText {
  switch (state) {
    case "enabled":
      return t(locale, "board.devices_push_status_enabled");
    case "disabled":
      return t(locale, "board.devices_push_status_disabled");
    case "reenable":
      return t(locale, "board.devices_push_status_reenable");
  }
}

function resolvePushStatusBadgeClass(state: PushDisplayState): string {
  switch (state) {
    case "enabled":
      return "bg-status-done-bg text-status-done-fg";
    case "reenable":
      return "bg-status-waiting-bg text-status-waiting-fg";
    case "disabled":
      return "bg-bg-subtle text-text-muted";
  }
}

function formatTestPushFeedback(
  locale: Locale,
  state: DeviceTestPushState | undefined,
): { readonly text: LocalizedText; readonly isError: boolean } | null {
  if (state === undefined || state.status === "sending") return null;
  if (state.status === "sent") {
    return { text: t(locale, "board.devices_test_push_sent"), isError: false };
  }
  return {
    text: state.expired
      ? t(locale, "board.devices_test_push_expired")
      : t(locale, "board.devices_test_push_failed"),
    isError: true,
  };
}

export function DevicePushControls(props: DevicePushControlsProps): ReactElement {
  const { locale, deviceId, push, testPushState, onSendTestPush } = props;
  const displayState = resolvePushDisplayState(push);
  const isSending = testPushState?.status === "sending";
  const feedback = formatTestPushFeedback(locale, testPushState);

  return (
    <div className="flex min-w-0 flex-col gap-1 pt-0.5">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span
          data-testid={`device-push-status-${deviceId}`}
          className={mergeClassNames(
            "inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-caption leading-tight font-semibold whitespace-nowrap",
            resolvePushStatusBadgeClass(displayState),
          )}
        >
          {formatPushStatusText(locale, displayState)}
        </span>
        {push.subscribed ? (
          <button
            type="button"
            disabled={isSending}
            data-testid={`device-test-push-${deviceId}`}
            aria-label={t(locale, isSending ? "board.devices_test_push_sending" : "board.devices_test_push_button_full")}
            title={t(locale, isSending ? "board.devices_test_push_sending" : "board.devices_test_push_button_full")}
            onClick={() => { onSendTestPush(deviceId); }}
            className="inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border-subtle bg-bg-raised px-3 py-1 text-caption leading-tight font-medium whitespace-nowrap text-text-primary transition-colors hover:border-border-strong hover:bg-bg-raised-hover disabled:cursor-not-allowed disabled:opacity-50 lg:min-h-9 lg:min-w-0"
          >
            {isSending
              ? t(locale, "board.devices_test_push_sending")
              : t(locale, "board.devices_test_push_button")}
          </button>
        ) : null}
      </div>
      {feedback !== null ? (
        <span
          role="status"
          className={mergeClassNames(
            "min-w-0 text-caption leading-tight font-medium wrap-anywhere",
            feedback.isError ? "text-danger-fg" : "text-status-done-fg",
          )}
        >
          {feedback.text}
        </span>
      ) : null}
      {push.staleReminderSuggested ? (
        <p
          title={t(locale, "board.devices_push_stale_hint_full")}
          className="m-0 text-caption leading-body wrap-anywhere text-status-waiting-fg"
        >
          <span aria-hidden="true">{t(locale, "board.devices_push_stale_hint")}</span>
          <span className="sr-only">{t(locale, "board.devices_push_stale_hint_full")}</span>
        </p>
      ) : null}
    </div>
  );
}
