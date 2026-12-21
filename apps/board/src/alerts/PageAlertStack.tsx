import type {
  AgentId,
  AgentStatus,
  DeviceId,
  PushDeliveryAlertEvent,
  WaitingKind,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { ReactElement } from "react";
import type { PageAlertEntry } from "../agents/state/board-store-projection.ts";
import { formatNonWaitingAgentStatusLabel } from "../agents/state/labels.ts";
import { mergeClassNames } from "../shared/shell/class-names.ts";

export interface PageAlertStackProps {
  readonly locale: Locale;
  readonly pageAlerts: readonly PageAlertEntry[];
  readonly pushDeliveryAlerts: readonly PushDeliveryAlertEvent[];
  readonly showEnablePushPrompt: boolean;
  readonly showDeniedPushHint: boolean;
  readonly canReenableOnThisDevice: (deviceId: DeviceId) => boolean;
  readonly onOpenAlertAgent: (agentId: AgentId, alertId: string) => void;
  readonly onDismissPageAlert: (alertId: string) => void;
  readonly onDismissPushDeliveryAlert: (deviceId: DeviceId) => void;
  readonly onRequestPushPermission: (dismissDeviceId?: DeviceId) => void;
}

const ALERT_ROW_BASE_CLASS =
  "flex w-full max-w-full min-w-0 shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-2 text-caption leading-body";

const PRIMARY_ACTION_BTN_CLASS =
  "min-h-9 shrink-0 cursor-pointer rounded-md border border-border-strong bg-bg-surface px-3 py-1.5 text-caption leading-tight font-semibold whitespace-nowrap text-text-primary transition-colors hover:bg-bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent";

const DISMISS_ACTION_BTN_CLASS =
  "min-h-9 shrink-0 cursor-pointer rounded-md border border-border-subtle bg-transparent px-3 py-1.5 text-caption leading-tight font-medium whitespace-nowrap text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent";

function formatAlertStatusLabel(
  locale: Locale,
  status: AgentStatus,
  waitingKind: WaitingKind | null,
): LocalizedText {
  if (status === "waiting") {
    if (waitingKind === "approval") return t(locale, "board.status_waiting_approval");
    if (waitingKind === "answer") return t(locale, "board.status_waiting_answer");
    if (waitingKind === "login") return t(locale, "board.status_waiting_login");
    return t(locale, "board.status_waiting");
  }
  return formatNonWaitingAgentStatusLabel(locale, status);
}

function formatPageAlertSummary(locale: Locale, entry: PageAlertEntry): LocalizedText {
  const { event } = entry;
  const firstItem = event.items[0];
  if (!event.merged && event.items.length === 1 && firstItem !== undefined) {
    return t(locale, "board.page_alert_single", {
      project: firstItem.projectName,
      agent: firstItem.agentName,
      status: formatAlertStatusLabel(locale, firstItem.status, firstItem.waitingKind),
    });
  }
  return t(locale, "board.page_alert_merged", {
    count: event.agentCount,
    status: formatAlertStatusLabel(locale, event.severity, event.waitingKind),
  });
}

function resolvePageAlertToneClass(severity: PageAlertEntry["event"]["severity"]): string {
  if (severity === "error") {
    return "border-danger-border bg-danger-bg text-danger-fg";
  }
  if (severity === "waiting") {
    return "border-warning-border bg-status-waiting-bg text-status-waiting-fg";
  }
  return "border-accent-border bg-accent-bg text-text-primary";
}

function PageAlertRow(props: {
  readonly locale: Locale;
  readonly entry: PageAlertEntry;
  readonly onOpenAlertAgent: (agentId: AgentId, alertId: string) => void;
  readonly onDismissPageAlert: (alertId: string) => void;
}): ReactElement {
  const { locale, entry } = props;
  const summary = formatPageAlertSummary(locale, entry);
  const firstAgentId = entry.event.items[0]?.agentId ?? null;
  return (
    <div
      className={mergeClassNames(ALERT_ROW_BASE_CLASS, resolvePageAlertToneClass(entry.event.severity))}
      role="status"
      aria-atomic="true"
      data-testid="page-alert"
    >
      <span className="min-w-0 flex-1 font-medium wrap-anywhere">{summary}</span>
      <div className="flex shrink-0 items-center gap-1.5">
        {firstAgentId !== null ? (
          <button
            type="button"
            data-testid="page-alert-open"
            aria-label={t(locale, "board.page_alert_open_aria", { summary })}
            onClick={() => { props.onOpenAlertAgent(firstAgentId, entry.id); }}
            className={PRIMARY_ACTION_BTN_CLASS}
          >
            {t(locale, "board.page_alert_open")}
          </button>
        ) : null}
        <button
          type="button"
          data-testid="page-alert-dismiss"
          aria-label={t(locale, "board.page_alert_dismiss_aria")}
          onClick={() => { props.onDismissPageAlert(entry.id); }}
          className={DISMISS_ACTION_BTN_CLASS}
        >
          {t(locale, "board.page_alert_dismiss")}
        </button>
      </div>
    </div>
  );
}

function PushDeliveryAlertRow(props: {
  readonly locale: Locale;
  readonly alert: PushDeliveryAlertEvent;
  readonly canReenable: boolean;
  readonly onRequestPushPermission: (dismissDeviceId?: DeviceId) => void;
  readonly onDismiss: (deviceId: DeviceId) => void;
}): ReactElement {
  const { locale, alert, canReenable } = props;
  const message = canReenable
    ? t(locale, "board.push_delivery_alert_current", { deviceName: alert.deviceName })
    : t(locale, "board.push_delivery_alert_other", { deviceName: alert.deviceName });
  return (
    <div
      className={mergeClassNames(ALERT_ROW_BASE_CLASS, "border-warning-border bg-status-waiting-bg text-status-waiting-fg")}
      role="alert"
      data-testid="push-delivery-alert"
    >
      <span className="min-w-0 flex-1 font-medium wrap-anywhere">{message}</span>
      <div className="flex shrink-0 items-center gap-1.5">
        {canReenable ? (
          <button
            type="button"
            onClick={() => { props.onRequestPushPermission(alert.deviceId); }}
            className={PRIMARY_ACTION_BTN_CLASS}
          >
            {t(locale, "board.push_reenable_button")}
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => { props.onDismiss(alert.deviceId); }}
          className={DISMISS_ACTION_BTN_CLASS}
        >
          {t(locale, "board.push_delivery_alert_dismiss")}
        </button>
      </div>
    </div>
  );
}

function PushEnablePromptRow(props: {
  readonly locale: Locale;
  readonly onRequestPushPermission: () => void;
}): ReactElement {
  return (
    <div
      className={mergeClassNames(ALERT_ROW_BASE_CLASS, "border-accent-border bg-accent-bg text-text-primary")}
      role="status"
      data-testid="push-enable-prompt"
    >
      <span className="min-w-0 flex-1 font-medium wrap-anywhere">
        {t(props.locale, "board.push_enable_prompt")}
      </span>
      <button
        type="button"
        onClick={props.onRequestPushPermission}
        className={PRIMARY_ACTION_BTN_CLASS}
      >
        {t(props.locale, "board.push_enable_button")}
      </button>
    </div>
  );
}

function PushDeniedHintRow(props: { readonly locale: Locale }): ReactElement {
  return (
    <div
      className={mergeClassNames(ALERT_ROW_BASE_CLASS, "border-warning-border bg-status-waiting-bg text-status-waiting-fg")}
      role="status"
      data-testid="push-denied-hint"
    >
      <span className="min-w-0 flex-1 font-medium wrap-anywhere">
        {t(props.locale, "board.push_denied_hint")}
      </span>
    </div>
  );
}

export function PageAlertStack(props: PageAlertStackProps): ReactElement | null {
  const hasCurrentDeviceDeliveryAlert = props.pushDeliveryAlerts.some((alert) =>
    props.canReenableOnThisDevice(alert.deviceId),
  );
  const showEnableBar = props.showEnablePushPrompt && !hasCurrentDeviceDeliveryAlert;
  const hasAny =
    props.pageAlerts.length > 0 ||
    props.pushDeliveryAlerts.length > 0 ||
    showEnableBar ||
    props.showDeniedPushHint;
  if (!hasAny) return null;

  return (
    <div
      role="region"
      className="flex w-full max-w-full min-w-0 shrink-0 flex-col"
      aria-label={t(props.locale, "board.page_alert_region_aria")}
    >
      {props.pushDeliveryAlerts.map((alert) => (
        <PushDeliveryAlertRow
          key={alert.deviceId}
          locale={props.locale}
          alert={alert}
          canReenable={props.canReenableOnThisDevice(alert.deviceId)}
          onRequestPushPermission={props.onRequestPushPermission}
          onDismiss={props.onDismissPushDeliveryAlert}
        />
      ))}
      {showEnableBar ? (
        <PushEnablePromptRow
          locale={props.locale}
          onRequestPushPermission={() => { props.onRequestPushPermission(); }}
        />
      ) : null}
      {props.showDeniedPushHint ? <PushDeniedHintRow locale={props.locale} /> : null}
      {props.pageAlerts.map((entry) => (
        <PageAlertRow
          key={entry.id}
          locale={props.locale}
          entry={entry}
          onOpenAlertAgent={props.onOpenAlertAgent}
          onDismissPageAlert={props.onDismissPageAlert}
        />
      ))}
    </div>
  );
}
