import type { DeviceId, DeviceSummary } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useRef, useState, type ReactElement } from "react";
import { formatBoardApiError } from "../../agents/state/labels.ts";
import { useOfflineNoticeShowsTailscaleHint } from "../../shared/shell/tailscale-hint-context.ts";
import type { BoardApiClientBundle, BoardApiErrorCode, InternalErrorDetail } from "../../shared/api/api-client.ts";
import { DetailedErrorAlert } from "../../shared/errors/DetailedErrorAlert.tsx";
import { AddDevicePanel } from "./AddDevicePanel.tsx";
import { DevicePushControls, type DeviceTestPushState } from "./DevicePushControls.tsx";
import { DeviceRevokeDialog } from "./DeviceRevokeDialog.tsx";
import {
  computeCalibratedServerNowMs,
  formatDeviceLastUsedRelative,
  formatDevicePairedAtLabel,
  isDeviceStale,
} from "./device-time.ts";
import { useDevicesController, type DevicesController } from "./use-devices-controller.ts";

export interface DevicesViewProps {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly now: () => number;
  readonly nowMs: number;
  readonly alertsNode?: ReactElement | null | undefined;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

interface DeviceRowProps {
  readonly locale: Locale;
  readonly device: DeviceSummary;
  readonly isCurrentDevice: boolean;
  readonly referenceServerNowMs: number;
  readonly isAnyRevoking: boolean;
  readonly testPushState: DeviceTestPushState | undefined;
  readonly onSendTestPush: (deviceId: DeviceId) => void;
  readonly onRequestRevoke: (triggerEl: HTMLElement) => void;
}

function DeviceRowInfo(props: {
  readonly locale: Locale;
  readonly device: DeviceSummary;
  readonly isCurrentDevice: boolean;
  readonly stale: boolean;
  readonly referenceServerNowMs: number;
  readonly testPushState: DeviceTestPushState | undefined;
  readonly onSendTestPush: (deviceId: DeviceId) => void;
}): ReactElement {
  const { locale, device, isCurrentDevice, stale, referenceServerNowMs } = props;
  const relativeLastUsed = formatDeviceLastUsedRelative(locale, device.lastUsedAt, referenceServerNowMs);
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="min-w-0 text-agent leading-tight font-semibold wrap-anywhere text-text-primary">
          {t(locale, "board.devices_name_value", { name: device.name })}
        </span>
        {isCurrentDevice ? (
          <span className="inline-flex shrink-0 items-center rounded-full bg-accent-bg px-2 py-0.5 text-caption leading-tight font-semibold whitespace-nowrap text-accent">
            {t(locale, "board.devices_current_badge")}
          </span>
        ) : null}
        {stale ? (
          <span className="inline-flex shrink-0 items-center rounded-full bg-status-waiting-bg px-2 py-0.5 text-caption leading-tight font-semibold whitespace-nowrap text-status-waiting-fg">
            {t(locale, "board.devices_stale_badge")}
          </span>
        ) : null}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-caption leading-tight text-text-muted">
        <span className="min-w-0 wrap-anywhere">{formatDevicePairedAtLabel(locale, device.pairedAt)}</span>
        <span className="min-w-0 wrap-anywhere">
          {t(locale, "board.devices_last_used", { relative: relativeLastUsed })}
        </span>
      </div>
      {device.push !== undefined ? (
        <DevicePushControls
          locale={locale}
          deviceId={device.id}
          push={device.push}
          testPushState={props.testPushState}
          onSendTestPush={props.onSendTestPush}
        />
      ) : null}
      {stale ? (
        <p className="m-0 text-caption leading-body wrap-anywhere text-status-waiting-fg">
          {t(locale, "board.devices_stale_revoke_hint")}
        </p>
      ) : null}
    </div>
  );
}

function DeviceRow(props: DeviceRowProps): ReactElement {
  const { locale, device, isCurrentDevice, referenceServerNowMs } = props;
  const stale = isDeviceStale(device.lastUsedAt, referenceServerNowMs);
  return (
    <li
      className="flex w-full min-w-0 items-start justify-between gap-3 py-3"
      data-testid={`device-row-${device.id}`}
    >
      <DeviceRowInfo
        locale={locale} device={device} isCurrentDevice={isCurrentDevice}
        stale={stale} referenceServerNowMs={referenceServerNowMs}
        testPushState={props.testPushState} onSendTestPush={props.onSendTestPush}
      />
      {!isCurrentDevice ? (
        <button
          type="button"
          disabled={props.isAnyRevoking}
          aria-label={t(locale, "board.devices_revoke_button_aria", { name: device.name })}
          onClick={(event) => { props.onRequestRevoke(event.currentTarget); }}
          className="shrink-0 cursor-pointer rounded-md border-0 bg-transparent px-2 py-1 text-caption leading-tight font-medium whitespace-nowrap text-text-muted hover:bg-danger-bg hover:text-danger-fg disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t(locale, "board.devices_revoke_button")}
        </button>
      ) : null}
    </li>
  );
}

function DevicesErrorAlert(props: {
  readonly locale: Locale;
  readonly code: BoardApiErrorCode;
  readonly detail: InternalErrorDetail | null;
  readonly retryAfterSeconds: number | null;
  readonly fallbackStep: "errors.step.devices_list" | "errors.step.devices_revoke";
  readonly onRetry?: () => void;
}): ReactElement {
  const suppressTailscaleHint = useOfflineNoticeShowsTailscaleHint();
  const retryBtn = props.onRetry !== undefined ? (
    <button
      type="button"
      onClick={props.onRetry}
      className="inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border-subtle bg-bg-raised px-3 py-1 text-caption leading-body font-medium whitespace-nowrap text-text-primary hover:border-border-strong hover:bg-bg-raised-hover lg:min-h-0 lg:min-w-0"
    >
      {t(props.locale, "board.devices_retry")}
    </button>
  ) : null;
  if (props.code === "INTERNAL_ERROR" && props.detail !== null) {
    return <DetailedErrorAlert locale={props.locale} detail={props.detail} variant="card" trailingAction={retryBtn} />;
  }
  const message = props.code === "INTERNAL_ERROR"
    ? t(props.locale, props.fallbackStep)
    : formatBoardApiError(props.locale, props.code, { retryAfterSeconds: props.retryAfterSeconds, suppressTailscaleHint });
  return (
    <div
      className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-danger-border bg-danger-bg px-3 py-2 text-caption leading-body text-danger-fg"
      role="alert"
    >
      <p className="m-0 min-w-0 wrap-anywhere">
        {message}
      </p>
      {retryBtn}
    </div>
  );
}

function DevicesListSection(props: {
  readonly locale: Locale;
  readonly nowMs: number;
  readonly controller: DevicesController;
  readonly onRequestRevoke: (device: DeviceSummary, triggerEl: HTMLElement) => void;
}): ReactElement {
  const { locale, nowMs, controller } = props;
  const { listState } = controller;
  if (listState.status === "loading") {
    return (
      <p className="m-0 rounded-xl bg-bg-surface p-4 text-caption leading-body text-text-secondary" role="status">
        {t(locale, "board.devices_loading")}
      </p>
    );
  }
  if (listState.status === "error") {
    return (
      <DevicesErrorAlert
        locale={locale} code={listState.error.code} detail={listState.error.detail}
        retryAfterSeconds={listState.error.retryAfterSeconds} fallbackStep="errors.step.devices_list"
        onRetry={controller.retryList}
      />
    );
  }
  if (listState.data.devices.length === 0) {
    return (
      <p className="m-0 rounded-xl bg-bg-surface p-4 text-caption leading-body text-text-secondary">
        {t(locale, "board.devices_empty")}
      </p>
    );
  }
  const currentDeviceId: DeviceId | null = listState.data.currentDeviceId;
  const referenceServerNowMs = computeCalibratedServerNowMs(
    listState.data.serverTime, listState.fetchedAtClientMs, nowMs,
  );
  return (
    <ul
      className="m-0 flex w-full min-w-0 list-none flex-col divide-y divide-border-subtle rounded-xl bg-bg-surface px-3 py-1"
      data-testid="devices-list"
    >
      {listState.data.devices.map((device) => (
        <DeviceRow
          key={device.id} locale={locale} device={device}
          isCurrentDevice={currentDeviceId !== null && device.id === currentDeviceId}
          referenceServerNowMs={referenceServerNowMs} isAnyRevoking={controller.revokingDeviceId !== null}
          testPushState={controller.testPushStates[device.id]}
          onSendTestPush={controller.sendTestPush}
          onRequestRevoke={(triggerEl) => { props.onRequestRevoke(device, triggerEl); }}
        />
      ))}
    </ul>
  );
}

function DevicesHeader(props: {
  readonly locale: Locale;
  readonly isAddingDevice: boolean;
  readonly onToggleAddDevice: () => void;
}): ReactElement {
  return (
    <header className="flex w-full min-w-0 items-center justify-between gap-2 border-b border-border-subtle pb-3">
      <h2 className="m-0 min-w-0 truncate text-project leading-tight font-semibold text-text-primary">
        {t(props.locale, "board.devices_title")}
      </h2>
      <button
        type="button"
        data-testid="devices-add-button"
        aria-expanded={props.isAddingDevice}
        onClick={props.onToggleAddDevice}
        className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border-0 bg-text-primary px-3 py-1.5 text-caption leading-tight font-semibold whitespace-nowrap text-bg-page hover:opacity-90"
      >
        <svg
          aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="2.4" strokeLinecap="round" className="size-3.5 shrink-0"
        >
          <path d="M12 5v14M5 12h14" />
        </svg>
        <span>{t(props.locale, "board.devices_add_button")}</span>
      </button>
    </header>
  );
}

export function DevicesView(props: DevicesViewProps): ReactElement {
  const [isAddingDevice, setIsAddingDevice] = useState<boolean>(false);
  const triggerButtonRef = useRef<HTMLElement | null>(null);
  const controller = useDevicesController({
    apiBundle: props.apiBundle, now: props.now,
    onUnauthorized: props.onUnauthorized, onVersionMismatch: props.onVersionMismatch,
  });
  const confirming = controller.confirmingDevice;
  const isSubmitting = confirming !== null && controller.revokingDeviceId === confirming.id;

  return (
    <section
      className="mx-auto flex min-h-0 w-full max-w-(--size-desktop-content-max) min-w-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-y-contain pb-2 lg:pb-6"
      data-testid="devices-view"
    >
      <div className="flex w-full min-w-0 shrink-0 flex-col">
        <DevicesHeader locale={props.locale} isAddingDevice={isAddingDevice} onToggleAddDevice={() => { setIsAddingDevice((v) => !v); }} />
        {props.alertsNode ?? null}
      </div>
      <div className="flex w-full min-w-0 flex-col gap-3">
        {controller.actionError !== null ? (
          <DevicesErrorAlert
            locale={props.locale} code={controller.actionError.code} detail={controller.actionError.detail}
            retryAfterSeconds={controller.actionError.retryAfterSeconds} fallbackStep="errors.step.devices_revoke"
          />
        ) : null}
        {isAddingDevice ? (
          <AddDevicePanel
            locale={props.locale} apiBundle={props.apiBundle} now={props.now}
            onClose={() => { setIsAddingDevice(false); }}
            onUnauthorized={props.onUnauthorized} onVersionMismatch={props.onVersionMismatch}
          />
        ) : null}
        <DevicesListSection
          locale={props.locale} nowMs={props.nowMs} controller={controller}
          onRequestRevoke={(device, triggerEl) => { triggerButtonRef.current = triggerEl; controller.requestRevoke(device); }}
        />
      </div>
      <DeviceRevokeDialog
        open={confirming !== null}
        title={t(props.locale, "board.devices_revoke_dialog_title")}
        description={t(props.locale, "board.devices_revoke_confirm_other", { name: confirming?.name ?? "" })}
        cancelLabel={t(props.locale, "board.devices_revoke_cancel")}
        confirmLabel={isSubmitting ? t(props.locale, "board.devices_revoke_submitting") : t(props.locale, "board.devices_revoke_confirm")}
        isSubmitting={isSubmitting}
        onCancel={controller.cancelRevoke}
        onConfirm={() => { if (confirming !== null) controller.confirmRevoke(confirming); }}
        finalFocus={() => (triggerButtonRef.current?.isConnected === true ? triggerButtonRef.current : null)}
      />
    </section>
  );
}
