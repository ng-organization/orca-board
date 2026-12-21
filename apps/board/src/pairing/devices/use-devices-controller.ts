import {
  ListDevicesOutputSchema,
  SendTestPushOutputSchema,
  type DeviceId,
  type DeviceSummary,
  type ListDevicesOutput,
} from "@orca-board/contract";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  classifyApiError,
  extractInternalErrorDetail,
  extractRateLimitRetrySeconds,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
  type InternalErrorDetail,
} from "../../shared/api/api-client.ts";
import type { DeviceTestPushState } from "./DevicePushControls.tsx";

interface ApiErrorInfo {
  readonly code: BoardApiErrorCode;
  readonly detail: InternalErrorDetail | null;
  readonly retryAfterSeconds: number | null;
}

type DevicesListState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly data: ListDevicesOutput; readonly fetchedAtClientMs: number }
  | { readonly status: "error"; readonly error: ApiErrorInfo };

export interface UseDevicesControllerParams {
  readonly apiBundle: BoardApiClientBundle;
  readonly now: () => number;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

export interface DevicesController {
  readonly listState: DevicesListState;
  readonly confirmingDevice: DeviceSummary | null;
  readonly revokingDeviceId: DeviceId | null;
  readonly actionError: ApiErrorInfo | null;
  readonly testPushStates: Readonly<Record<string, DeviceTestPushState>>;
  readonly retryList: () => void;
  readonly requestRevoke: (device: DeviceSummary) => void;
  readonly cancelRevoke: () => void;
  readonly confirmRevoke: (device: DeviceSummary) => void;
  readonly sendTestPush: (deviceId: DeviceId) => void;
}

function toApiErrorInfo(err: unknown): ApiErrorInfo {
  return {
    code: classifyApiError(err),
    detail: extractInternalErrorDetail(err),
    retryAfterSeconds: extractRateLimitRetrySeconds(err),
  };
}

function dispatchGlobalAuthOrVersionError(
  info: ApiErrorInfo,
  callbacks: Pick<UseDevicesControllerParams, "onUnauthorized" | "onVersionMismatch">,
): boolean {
  if (info.code === "UNAUTHORIZED") {
    callbacks.onUnauthorized();
    return true;
  }
  if (info.code === "CONTRACT_VERSION_MISMATCH") {
    callbacks.onVersionMismatch();
    return true;
  }
  return false;
}

function removeDeviceFromState(prev: DevicesListState, removedId: DeviceId): DevicesListState {
  if (prev.status !== "ready") return prev;
  return {
    ...prev,
    data: {
      ...prev.data,
      devices: prev.data.devices.filter((item) => item.id !== removedId),
    },
  };
}

function useDevicesListEffect(params: {
  readonly apiBundle: BoardApiClientBundle;
  readonly reloadNonce: number;
  readonly mountedRef: React.RefObject<boolean>;
  readonly paramsRef: React.RefObject<UseDevicesControllerParams>;
  readonly setListState: React.Dispatch<React.SetStateAction<DevicesListState>>;
}): void {
  const { apiBundle, reloadNonce, mountedRef, paramsRef, setListState } = params;
  useEffect(() => {
    let cancelled = false;
    const isActive = (): boolean => !cancelled && mountedRef.current;
    apiBundle.client.devices
      .list()
      .then((raw) => {
        if (!isActive()) return;
        const parsed = ListDevicesOutputSchema.safeParse(raw);
        if (!parsed.success) {
          setListState({ status: "error", error: { code: "INTERNAL_ERROR", detail: null, retryAfterSeconds: null } });
        } else {
          setListState({ status: "ready", data: parsed.data, fetchedAtClientMs: paramsRef.current.now() });
        }
      })
      .catch((err: unknown) => {
        const info = toApiErrorInfo(err);
        if (!dispatchGlobalAuthOrVersionError(info, paramsRef.current) && isActive()) {
          setListState({ status: "error", error: info });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [apiBundle, mountedRef, paramsRef, reloadNonce, setListState]);
}

function useSendTestPushAction(
  mountedRef: React.RefObject<boolean>,
  paramsRef: React.RefObject<UseDevicesControllerParams>,
) {
  const [testPushStates, setTestPushStates] = useState<Readonly<Record<string, DeviceTestPushState>>>({});
  const inFlightTestPushRef = useRef<Set<DeviceId>>(new Set());

  const sendTestPush = useCallback((deviceId: DeviceId): void => {
    if (inFlightTestPushRef.current.has(deviceId)) return;
    inFlightTestPushRef.current.add(deviceId);
    setTestPushStates((prev) => ({ ...prev, [deviceId]: { status: "sending" } }));
    paramsRef.current.apiBundle.client.alerts
      .sendTestPush({ deviceId })
      .then((raw) => {
        inFlightTestPushRef.current.delete(deviceId);
        if (!mountedRef.current) return;
        const parsed = SendTestPushOutputSchema.safeParse(raw);
        if (parsed.success && parsed.data.status === "ok") {
          setTestPushStates((prev) => ({ ...prev, [deviceId]: { status: "sent" } }));
        } else {
          const expired = parsed.success && parsed.data.status === "expired";
          setTestPushStates((prev) => ({ ...prev, [deviceId]: { status: "failed", expired } }));
        }
      })
      .catch((err: unknown) => {
        inFlightTestPushRef.current.delete(deviceId);
        const info = toApiErrorInfo(err);
        const handledGlobally = dispatchGlobalAuthOrVersionError(info, paramsRef.current);
        if (mountedRef.current) {
          setTestPushStates((prev) =>
            handledGlobally
              ? Object.fromEntries(Object.entries(prev).filter(([key]) => key !== deviceId))
              : { ...prev, [deviceId]: { status: "failed", expired: info.code === "PUSH_SUBSCRIPTION_NOT_FOUND" } },
          );
        }
      });
  }, [mountedRef, paramsRef]);

  return { testPushStates, sendTestPush };
}

export function useDevicesController(params: UseDevicesControllerParams): DevicesController {
  const [listState, setListState] = useState<DevicesListState>({ status: "loading" });
  const [reloadNonce, setReloadNonce] = useState<number>(0);
  const [confirmingDevice, setConfirmingDevice] = useState<DeviceSummary | null>(null);
  const [revokingDeviceId, setRevokingDeviceId] = useState<DeviceId | null>(null);
  const [actionError, setActionError] = useState<ApiErrorInfo | null>(null);
  const mountedRef = useRef<boolean>(true);
  const inFlightRevokeRef = useRef<boolean>(false);
  const paramsRef = useRef<UseDevicesControllerParams>(params);

  useEffect(() => { paramsRef.current = params; });
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useDevicesListEffect({
    apiBundle: params.apiBundle, reloadNonce, mountedRef, paramsRef, setListState,
  });

  const retryList = useCallback((): void => {
    setActionError(null); setListState({ status: "loading" }); setReloadNonce((n) => n + 1);
  }, []);
  const requestRevoke = useCallback((device: DeviceSummary): void => {
    if (!inFlightRevokeRef.current) { setActionError(null); setConfirmingDevice(device); }
  }, []);
  const cancelRevoke = useCallback((): void => {
    if (!inFlightRevokeRef.current) setConfirmingDevice(null);
  }, []);

  const confirmRevoke = useCallback((device: DeviceSummary): void => {
    if (inFlightRevokeRef.current) return;
    inFlightRevokeRef.current = true;
    setActionError(null);
    setRevokingDeviceId(device.id);
    paramsRef.current.apiBundle.client.devices
      .revoke({ deviceId: device.id })
      .then(() => {
        inFlightRevokeRef.current = false;
        if (mountedRef.current) {
          setRevokingDeviceId(null); setConfirmingDevice(null);
          setListState((prev) => removeDeviceFromState(prev, device.id));
          setReloadNonce((n) => n + 1);
        }
      })
      .catch((err: unknown) => {
        inFlightRevokeRef.current = false;
        const info = toApiErrorInfo(err);
        const handledGlobally = dispatchGlobalAuthOrVersionError(info, paramsRef.current);
        if (mountedRef.current) {
          setRevokingDeviceId(null); setConfirmingDevice(null);
          if (!handledGlobally) setActionError(info);
        }
      });
  }, []);

  const { testPushStates, sendTestPush } = useSendTestPushAction(mountedRef, paramsRef);

  return {
    listState, confirmingDevice, revokingDeviceId, actionError, testPushStates,
    retryList, requestRevoke, cancelRevoke, confirmRevoke, sendTestPush,
  };
}
