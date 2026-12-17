import {
  ListDevicesOutputSchema,
  type DeviceId,
  type DeviceSummary,
  type ListDevicesOutput,
} from "@orca-board/contract";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  classifyApiError,
  extractRateLimitRetrySeconds,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
} from "../../shared/api/api-client.ts";

interface ApiErrorInfo {
  readonly code: BoardApiErrorCode;
  readonly retryAfterSeconds: number | null;
}

type DevicesListState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly data: ListDevicesOutput; readonly fetchedAtClientMs: number }
  | { readonly status: "error"; readonly error: ApiErrorInfo };

export interface UseDevicesControllerParams {
  readonly apiBundle: BoardApiClientBundle;
  readonly now: () => number;
  readonly onSelfRevokeStart?: (() => void) | undefined;
  readonly onSelfRevokeFailed?: (() => void) | undefined;
  readonly onSelfRevoked: () => void;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

export interface DevicesController {
  readonly listState: DevicesListState;
  readonly confirmingDeviceId: DeviceId | null;
  readonly revokingDeviceId: DeviceId | null;
  readonly actionError: ApiErrorInfo | null;
  readonly retryList: () => void;
  readonly requestRevoke: (deviceId: DeviceId) => void;
  readonly cancelRevoke: () => void;
  readonly confirmRevoke: (device: DeviceSummary, currentDeviceId: DeviceId | null) => void;
}

function toApiErrorInfo(err: unknown): ApiErrorInfo {
  return {
    code: classifyApiError(err),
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
          setListState({ status: "error", error: { code: "INTERNAL_ERROR", retryAfterSeconds: null } });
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

function handleRevokeFailure(params: {
  readonly err: unknown;
  readonly isSelf: boolean;
  readonly isMounted: boolean;
  readonly currentParams: UseDevicesControllerParams;
  readonly setRevokingDeviceId: (next: DeviceId | null) => void;
  readonly setActionError: (next: ApiErrorInfo | null) => void;
}): void {
  const info = toApiErrorInfo(params.err);
  if (params.isSelf && info.code === "UNAUTHORIZED") {
    params.currentParams.onSelfRevoked();
    return;
  }
  if (params.isSelf) {
    params.currentParams.onSelfRevokeFailed?.();
  }
  const handledGlobally = dispatchGlobalAuthOrVersionError(info, params.currentParams);
  if (params.isMounted) {
    params.setRevokingDeviceId(null);
    if (!handledGlobally) {
      params.setActionError(info);
    }
  }
}

export function useDevicesController(params: UseDevicesControllerParams): DevicesController {
  const [listState, setListState] = useState<DevicesListState>({ status: "loading" });
  const [reloadNonce, setReloadNonce] = useState<number>(0);
  const [confirmingDeviceId, setConfirmingDeviceId] = useState<DeviceId | null>(null);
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

  const requestRevoke = useCallback((deviceId: DeviceId): void => {
    if (!inFlightRevokeRef.current) { setActionError(null); setConfirmingDeviceId(deviceId); }
  }, []);

  const cancelRevoke = useCallback((): void => {
    if (!inFlightRevokeRef.current) setConfirmingDeviceId(null);
  }, []);

  const confirmRevoke = useCallback((device: DeviceSummary, currentDeviceId: DeviceId | null): void => {
    if (inFlightRevokeRef.current) return;
    inFlightRevokeRef.current = true;
    setActionError(null);
    setRevokingDeviceId(device.id);
    const isSelf = currentDeviceId !== null && device.id === currentDeviceId;
    if (isSelf) paramsRef.current.onSelfRevokeStart?.();
    paramsRef.current.apiBundle.client.devices
      .revoke({ deviceId: device.id })
      .then(() => {
        inFlightRevokeRef.current = false;
        if (isSelf) { paramsRef.current.onSelfRevoked(); return; }
        if (mountedRef.current) {
          setRevokingDeviceId(null); setConfirmingDeviceId(null);
          setListState((prev) => removeDeviceFromState(prev, device.id));
          setReloadNonce((n) => n + 1);
        }
      })
      .catch((err: unknown) => {
        inFlightRevokeRef.current = false;
        handleRevokeFailure({
          err, isSelf, isMounted: mountedRef.current, currentParams: paramsRef.current,
          setRevokingDeviceId, setActionError,
        });
      });
  }, []);

  return {
    listState, confirmingDeviceId, revokingDeviceId, actionError,
    retryList, requestRevoke, cancelRevoke, confirmRevoke,
  };
}
