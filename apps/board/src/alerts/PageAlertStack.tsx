import type { AgentId, DeviceId, PushDeliveryAlertEvent } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { useSyncExternalStore, type MouseEvent, type ReactElement } from "react";
import { useAlertMobileDrawerOpener, useMobileDrawerController } from "../agents/shell/MobileDrawerContext.tsx";
import { readIsWideViewport, subscribeWideViewport } from "../agents/sidebar/board-viewport.ts";
import { formatAgentDisplayName } from "../agents/state/labels.ts";
import { mergeClassNames } from "../shared/shell/class-names.ts";
import { discardHeldTerminalComposition } from "../terminals/input/TerminalInputProxy.tsx";
import { StatusDotIcon } from "../terminals/tree/TerminalTreeParts.tsx";
import type { PageAlertAttentionStatus, PageAlertSummaryModel } from "./page-alert-summary.ts";

export interface PageAlertStackProps {
  readonly locale: Locale;
  readonly summary: PageAlertSummaryModel | null;
  readonly pushDeliveryAlerts: readonly PushDeliveryAlertEvent[];
  readonly showEnablePushPrompt: boolean;
  readonly showDeniedPushHint: boolean;
  readonly canReenableOnThisDevice: (deviceId: DeviceId) => boolean;
  readonly onOpenAlertAgent: (agentId: AgentId) => void;
  readonly onDismissSummary: () => void;
  readonly onDismissPushDeliveryAlert: (deviceId: DeviceId) => void;
  readonly onRequestPushPermission: (dismissDeviceId?: DeviceId) => void;
}

const ALERT_ROW_BASE_CLASS =
  "flex w-full max-w-full min-w-0 shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-2 text-caption leading-body";

const PRIMARY_ACTION_BTN_CLASS =
  "min-h-11 shrink-0 cursor-pointer rounded-md border border-border-strong bg-bg-surface px-3 py-1.5 text-caption leading-tight font-semibold whitespace-nowrap text-text-primary transition-colors hover:bg-bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent lg:min-h-9";

const DISMISS_ACTION_BTN_CLASS =
  "min-h-11 shrink-0 cursor-pointer rounded-md border border-border-subtle bg-transparent px-3 py-1.5 text-caption leading-tight font-medium whitespace-nowrap text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent lg:min-h-9";

function formatSummaryStatusWord(
  locale: Locale,
  status: PageAlertAttentionStatus,
): LocalizedText {
  return status === "waiting"
    ? t(locale, "board.status_waiting")
    : t(locale, "board.status_error");
}

function statusTextToneClass(status: PageAlertAttentionStatus): string {
  return status === "waiting" ? "text-status-waiting-fg" : "text-status-error-fg";
}

function formatSummaryFullText(
  locale: Locale,
  summary: PageAlertSummaryModel,
): LocalizedText {
  if (summary.kind === "single") {
    const displayName = formatAgentDisplayName(locale, summary.item.agent);
    const statusWord = formatSummaryStatusWord(locale, summary.item.status);
    return t(locale, "board.agent_name", {
      name: `${t(locale, "board.page_alert_summary_agent", { name: displayName })}${statusWord}`,
    });
  }
  const leadStatus: PageAlertAttentionStatus = summary.waitingCount > 0 ? "waiting" : "error";
  const leadCount = leadStatus === "waiting" ? summary.waitingCount : summary.errorCount;
  const lead = `${t(locale, "board.page_alert_summary_lead", { count: leadCount })}${formatSummaryStatusWord(locale, leadStatus)}`;
  const raw =
    summary.waitingCount > 0 && summary.errorCount > 0
      ? `${lead}${t(locale, "board.page_alert_summary_more", { count: summary.errorCount })}${formatSummaryStatusWord(locale, "error")}`
      : lead;
  return t(locale, "board.agent_name", { name: raw });
}

function SummaryStatusDots(props: {
  readonly summary: PageAlertSummaryModel;
}): ReactElement {
  const showWaiting =
    props.summary.kind === "single"
      ? props.summary.item.status === "waiting"
      : props.summary.waitingCount > 0;
  const showError =
    props.summary.kind === "single"
      ? props.summary.item.status === "error"
      : props.summary.errorCount > 0;
  return (
    <span className="inline-flex shrink-0 items-center gap-0.5" aria-hidden="true">
      {showWaiting ? (
        <span className="status-dot status-dot--waiting">
          <StatusDotIcon kind="waiting" />
        </span>
      ) : null}
      {showError ? (
        <span className="status-dot status-dot--error">
          <StatusDotIcon kind="error" />
        </span>
      ) : null}
    </span>
  );
}

function SingleAgentSummaryCopy(props: {
  readonly locale: Locale;
  readonly summary: Extract<PageAlertSummaryModel, { readonly kind: "single" }>;
}): ReactElement {
  const { locale, summary } = props;
  const displayName = formatAgentDisplayName(locale, summary.item.agent);
  const statusWord = formatSummaryStatusWord(locale, summary.item.status);
  return (
    <>
      <span className="min-w-0 shrink truncate font-medium text-text-primary">
        {t(locale, "board.page_alert_summary_agent", { name: displayName })}
      </span>
      <span
        data-summary-status={summary.item.status}
        className={mergeClassNames("shrink-0 whitespace-nowrap font-medium", statusTextToneClass(summary.item.status))}
      >
        {statusWord}
      </span>
    </>
  );
}

function MultipleAgentsFullSummaryCopy(props: {
  readonly locale: Locale;
  readonly summary: Extract<PageAlertSummaryModel, { readonly kind: "multiple" }>;
}): ReactElement {
  const { locale, summary } = props;
  const leadStatus: PageAlertAttentionStatus = summary.waitingCount > 0 ? "waiting" : "error";
  const leadCount = leadStatus === "waiting" ? summary.waitingCount : summary.errorCount;
  const hasBoth = summary.waitingCount > 0 && summary.errorCount > 0;
  return (
    <span className="min-w-0 truncate font-medium whitespace-nowrap text-text-primary">
      <span>{t(locale, "board.page_alert_summary_lead", { count: leadCount })}</span>
      <span
        data-summary-status={leadStatus}
        className={mergeClassNames("whitespace-nowrap font-medium", statusTextToneClass(leadStatus))}
      >
        {formatSummaryStatusWord(locale, leadStatus)}
      </span>
      {hasBoth ? (
        <>
          <span className="text-text-secondary">{t(locale, "board.page_alert_summary_more", { count: summary.errorCount })}</span>
          <span
            data-summary-status="error"
            className={mergeClassNames("whitespace-nowrap font-medium", statusTextToneClass("error"))}
          >
            {formatSummaryStatusWord(locale, "error")}
          </span>
        </>
      ) : null}
    </span>
  );
}

function MultipleAgentsSummaryCopy(props: {
  readonly summary: Extract<PageAlertSummaryModel, { readonly kind: "multiple" }>;
}): ReactElement {
  const { summary } = props;
  return (
    <span className="inline-flex min-w-0 items-center gap-2 font-medium whitespace-nowrap">
      {summary.waitingCount > 0 ? (
        <span className="inline-flex shrink-0 items-center gap-1">
          <span className="status-dot status-dot--waiting" aria-hidden="true">
            <StatusDotIcon kind="waiting" />
          </span>
          <span
            data-summary-status="waiting"
            className="whitespace-nowrap text-status-waiting-fg tabular-nums"
          >
            {summary.waitingCount}
          </span>
        </span>
      ) : null}
      {summary.errorCount > 0 ? (
        <span className="inline-flex shrink-0 items-center gap-1">
          <span className="status-dot status-dot--error" aria-hidden="true">
            <StatusDotIcon kind="error" />
          </span>
          <span
            data-summary-status="error"
            className="whitespace-nowrap text-status-error-fg tabular-nums"
          >
            {summary.errorCount}
          </span>
        </span>
      ) : null}
    </span>
  );
}

function SummaryChevronIcon(): ReactElement {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" className="ml-auto size-3.5 shrink-0 text-text-muted">
      <path d="M6 3.5L10.5 8L6 12.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function SummaryDismissIcon(): ReactElement {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" className="size-3.5 shrink-0">
      <path d="M4.5 4.5L11.5 11.5M11.5 4.5L4.5 11.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

function PageAlertSummaryRow(props: {
  readonly locale: Locale;
  readonly summary: PageAlertSummaryModel;
  readonly onOpenAlertAgent: (agentId: AgentId) => void;
  readonly onDismissSummary: () => void;
}): ReactElement {
  const { locale, summary } = props;
  const isWideViewport = useSyncExternalStore(subscribeWideViewport, readIsWideViewport, () => false);
  const openDrawerFromAlert = useAlertMobileDrawerOpener();
  const mobileDrawer = useMobileDrawerController();
  const fullSummaryText = formatSummaryFullText(locale, summary);
  const handleOpen = (event: MouseEvent<HTMLButtonElement>): void => {
    if (summary.kind === "single") {
      discardHeldTerminalComposition();
      props.onOpenAlertAgent(summary.item.agentId);
      return;
    }
    if (openDrawerFromAlert !== null) {
      openDrawerFromAlert(event.currentTarget);
      return;
    }
    mobileDrawer?.onOpenDrawer();
  };
  return (
    <div className="flex w-full min-w-0 px-1.5 py-2 lg:px-4 lg:py-0.5">
      <div
        role="status"
        aria-atomic="true"
        data-testid="page-alert-summary"
        className="flex min-h-7 w-full max-w-full min-w-0 items-center rounded-md border border-solid border-border-subtle bg-bg-surface text-caption leading-tight text-text-primary"
      >
        <button
          type="button"
          data-testid="page-alert-summary-open"
          aria-label={fullSummaryText}
          title={fullSummaryText}
          onClick={handleOpen}
          className="group -my-2 flex min-h-11 min-w-11 flex-1 cursor-pointer items-center border-0 bg-transparent p-0 text-left font-sans text-caption leading-tight text-text-primary focus-visible:outline-none lg:my-0 lg:min-h-0 lg:min-w-0"
        >
          <span className="flex h-6.5 w-full min-w-0 items-center gap-1.5 rounded-l-md py-1 pr-1.5 pl-2 transition-colors group-hover:bg-bg-hover group-active:bg-bg-hover group-focus-visible:outline-2 group-focus-visible:-outline-offset-2 group-focus-visible:outline-accent">
            {summary.kind === "single" ? (
              <>
                <SummaryStatusDots summary={summary} />
                <SingleAgentSummaryCopy locale={locale} summary={summary} />
              </>
            ) : isWideViewport ? (
              <>
                <SummaryStatusDots summary={summary} />
                <MultipleAgentsFullSummaryCopy locale={locale} summary={summary} />
              </>
            ) : (
              <MultipleAgentsSummaryCopy summary={summary} />
            )}
            <SummaryChevronIcon />
          </span>
        </button>
        <button
          type="button"
          data-testid="page-alert-summary-dismiss"
          aria-label={t(locale, "board.page_alert_dismiss_aria")}
          onClick={props.onDismissSummary}
          className="group -my-2 mr-0.5 inline-flex size-11 shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 text-text-muted focus-visible:outline-none lg:my-0 lg:size-6"
        >
          <span className="inline-flex size-6 items-center justify-center rounded-sm transition-colors group-hover:bg-bg-hover group-hover:text-text-primary group-active:bg-bg-hover group-focus-visible:outline-2 group-focus-visible:-outline-offset-2 group-focus-visible:outline-accent">
            <SummaryDismissIcon />
          </span>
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
    props.summary !== null ||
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
      {props.summary !== null ? (
        <PageAlertSummaryRow
          locale={props.locale}
          summary={props.summary}
          onOpenAlertAgent={props.onOpenAlertAgent}
          onDismissSummary={props.onDismissSummary}
        />
      ) : null}
    </div>
  );
}
