import type { DeviceId, DeviceSummary } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useState, type ReactElement } from "react";
import { formatBoardApiError } from "../../agents/labels.ts";
import type { BoardApiClientBundle } from "../../shared/api-client.ts";
import { AddDevicePanel } from "./AddDevicePanel.tsx";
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
  readonly boardOrigin: string;
  readonly now: () => number;
  readonly nowMs: number;
  readonly onBack: () => void;
  readonly onSelfRevokeStart?: () => void;
  readonly onSelfRevokeFailed?: () => void;
  readonly onSelfRevoked: () => void;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

interface DeviceRowProps {
  readonly locale: Locale;
  readonly device: DeviceSummary;
  readonly isCurrentDevice: boolean;
  readonly referenceServerNowMs: number;
  readonly isConfirming: boolean;
  readonly isRevoking: boolean;
  readonly isAnyRevoking: boolean;
  readonly onRequestRevoke: () => void;
  readonly onCancelRevoke: () => void;
  readonly onConfirmRevoke: () => void;
}

function DeviceRevokeConfirmBox(props: {
  readonly locale: Locale;
  readonly device: DeviceSummary;
  readonly isCurrentDevice: boolean;
  readonly isRevoking: boolean;
  readonly onCancelRevoke: () => void;
  readonly onConfirmRevoke: () => void;
}): ReactElement {
  const { locale, device, isCurrentDevice, isRevoking } = props;
  const confirmMessage = isCurrentDevice
    ? t(locale, "board.devices_revoke_confirm_self")
    : t(locale, "board.devices_revoke_confirm_other", { name: device.name });
  return (
    <div className="devices-confirm-box" data-testid={`device-revoke-confirm-${device.id}`}>
      <p className="devices-confirm-text">{confirmMessage}</p>
      <div className="devices-confirm-buttons">
        <button type="button" className="secondary-button" disabled={isRevoking} onClick={props.onCancelRevoke}>
          {t(locale, "board.devices_revoke_cancel")}
        </button>
        <button type="button" className="danger-solid-button" disabled={isRevoking} onClick={props.onConfirmRevoke}>
          {isRevoking ? t(locale, "board.devices_revoke_submitting") : t(locale, "board.devices_revoke_confirm")}
        </button>
      </div>
    </div>
  );
}

function DeviceRowInfo(props: {
  readonly locale: Locale;
  readonly device: DeviceSummary;
  readonly isCurrentDevice: boolean;
  readonly stale: boolean;
  readonly referenceServerNowMs: number;
}): ReactElement {
  const { locale, device, isCurrentDevice, stale, referenceServerNowMs } = props;
  const relativeLastUsed = formatDeviceLastUsedRelative(locale, device.lastUsedAt, referenceServerNowMs);
  return (
    <div className="devices-item-info">
      <div className="devices-item-heading">
        <span className="devices-item-name">{t(locale, "board.devices_name_value", { name: device.name })}</span>
        {isCurrentDevice ? (
          <span className="devices-badge devices-badge--current">{t(locale, "board.devices_current_badge")}</span>
        ) : null}
        {stale ? (
          <span className="devices-badge devices-badge--stale">{t(locale, "board.devices_stale_badge")}</span>
        ) : null}
      </div>
      <div className="devices-item-meta">
        <span className="devices-meta-part">{formatDevicePairedAtLabel(locale, device.pairedAt)}</span>
        <span className="devices-meta-part">
          {t(locale, "board.devices_last_used", { relative: relativeLastUsed })}
        </span>
      </div>
      {stale ? <p className="devices-stale-hint">{t(locale, "board.devices_stale_revoke_hint")}</p> : null}
    </div>
  );
}

function DeviceRow(props: DeviceRowProps): ReactElement {
  const { locale, device, isCurrentDevice, referenceServerNowMs, isConfirming, isRevoking } = props;
  const stale = isDeviceStale(device.lastUsedAt, referenceServerNowMs);
  return (
    <li className={`devices-item${stale ? " devices-item--stale" : ""}`} data-testid={`device-row-${device.id}`}>
      <div className="devices-item-main">
        <DeviceRowInfo
          locale={locale} device={device} isCurrentDevice={isCurrentDevice}
          stale={stale} referenceServerNowMs={referenceServerNowMs}
        />
        {!isConfirming ? (
          <div className="devices-row-actions">
            <button
              type="button" className="danger-outline-button" disabled={props.isAnyRevoking}
              aria-label={t(locale, "board.devices_revoke_button_aria", { name: device.name })}
              onClick={props.onRequestRevoke}
            >
              {t(locale, "board.devices_revoke_button")}
            </button>
          </div>
        ) : null}
      </div>
      {isConfirming ? (
        <DeviceRevokeConfirmBox
          locale={locale} device={device} isCurrentDevice={isCurrentDevice}
          isRevoking={isRevoking} onCancelRevoke={props.onCancelRevoke} onConfirmRevoke={props.onConfirmRevoke}
        />
      ) : null}
    </li>
  );
}

function DevicesListSection(props: {
  readonly locale: Locale;
  readonly nowMs: number;
  readonly controller: DevicesController;
}): ReactElement {
  const { locale, nowMs, controller } = props;
  const { listState } = controller;

  if (listState.status === "loading") {
    return <p className="devices-state-note" role="status">{t(locale, "board.devices_loading")}</p>;
  }
  if (listState.status === "error") {
    return (
      <div className="devices-inline-error" role="alert">
        <p className="devices-inline-error-text">
          {formatBoardApiError(locale, listState.error.code, {
            retryAfterSeconds: listState.error.retryAfterSeconds,
          })}
        </p>
        <button type="button" className="secondary-button" onClick={controller.retryList}>
          {t(locale, "board.devices_retry")}
        </button>
      </div>
    );
  }
  if (listState.data.devices.length === 0) {
    return <p className="devices-state-note">{t(locale, "board.devices_empty")}</p>;
  }

  const currentDeviceId: DeviceId | null = listState.data.currentDeviceId;
  const referenceServerNowMs = computeCalibratedServerNowMs(
    listState.data.serverTime, listState.fetchedAtClientMs, nowMs,
  );
  const isAnyRevoking = controller.revokingDeviceId !== null;
  return (
    <ul className="devices-list" data-testid="devices-list">
      {listState.data.devices.map((device) => (
        <DeviceRow
          key={device.id} locale={locale} device={device}
          isCurrentDevice={currentDeviceId !== null && device.id === currentDeviceId}
          referenceServerNowMs={referenceServerNowMs}
          isConfirming={controller.confirmingDeviceId === device.id}
          isRevoking={controller.revokingDeviceId === device.id}
          isAnyRevoking={isAnyRevoking}
          onRequestRevoke={() => { controller.requestRevoke(device.id); }}
          onCancelRevoke={controller.cancelRevoke}
          onConfirmRevoke={() => { controller.confirmRevoke(device, currentDeviceId); }}
        />
      ))}
    </ul>
  );
}

function DevicesHeader(props: {
  readonly locale: Locale;
  readonly onBack: () => void;
  readonly onAddDevice: () => void;
}): ReactElement {
  return (
    <header className="detail-header devices-header">
      <div className="detail-header-left devices-header-left">
        <button type="button" className="detail-back-button" data-testid="devices-back-button" onClick={props.onBack}>
          {t(props.locale, "board.devices_back")}
        </button>
        <h2 className="devices-title">{t(props.locale, "board.devices_title")}</h2>
      </div>
      <div className="detail-header-right devices-header-right">
        <button type="button" className="primary-button" data-testid="devices-add-button" onClick={props.onAddDevice}>
          {t(props.locale, "board.devices_add_button")}
        </button>
      </div>
    </header>
  );
}

export function DevicesView(props: DevicesViewProps): ReactElement {
  const [isAddingDevice, setIsAddingDevice] = useState<boolean>(false);
  const controller = useDevicesController({
    apiBundle: props.apiBundle, now: props.now,
    onSelfRevokeStart: props.onSelfRevokeStart, onSelfRevokeFailed: props.onSelfRevokeFailed,
    onSelfRevoked: props.onSelfRevoked,
    onUnauthorized: props.onUnauthorized, onVersionMismatch: props.onVersionMismatch,
  });

  return (
    <section className="devices-view" data-testid="devices-view">
      <DevicesHeader
        locale={props.locale} onBack={props.onBack}
        onAddDevice={() => { setIsAddingDevice(true); }}
      />
      <div className="devices-content">
        {controller.actionError !== null ? (
          <div className="devices-inline-error" role="alert">
            <p className="devices-inline-error-text">
              {formatBoardApiError(props.locale, controller.actionError.code, {
                retryAfterSeconds: controller.actionError.retryAfterSeconds,
              })}
            </p>
          </div>
        ) : null}
        {isAddingDevice ? (
          <AddDevicePanel
            locale={props.locale} apiBundle={props.apiBundle} boardOrigin={props.boardOrigin} now={props.now}
            onClose={() => { setIsAddingDevice(false); }}
            onUnauthorized={props.onUnauthorized} onVersionMismatch={props.onVersionMismatch}
          />
        ) : null}
        <DevicesListSection locale={props.locale} nowMs={props.nowMs} controller={controller} />
      </div>
    </section>
  );
}
