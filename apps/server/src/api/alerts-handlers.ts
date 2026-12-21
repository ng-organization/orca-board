import type {
  DeviceId,
  DevicePushStatus,
  GetPushConfigOutput,
  ListDevicesOutput,
  ReportPresenceInput,
  ReportPresenceOutput,
  RotateVapidOutput,
  SendTestPushInput,
  SendTestPushOutput,
  SubscribePushInput,
  SubscribePushOutput,
  UnsubscribePushOutput,
} from "@orca-board/contract";
import { AlertsServiceError } from "../service/alerts-service.ts";
import { buildOrpcError } from "./segment3-handlers.ts";

export interface AlertsRouterService {
  getPushConfig(): GetPushConfigOutput | Promise<GetPushConfigOutput>;
  subscribePush(
    deviceId: DeviceId | null,
    input: SubscribePushInput,
  ): SubscribePushOutput | Promise<SubscribePushOutput>;
  unsubscribePush(
    deviceId: DeviceId | null,
  ): UnsubscribePushOutput | Promise<UnsubscribePushOutput>;
  sendTestPush(
    input: SendTestPushInput,
  ): SendTestPushOutput | Promise<SendTestPushOutput>;
  rotateVapid(): RotateVapidOutput | Promise<RotateVapidOutput>;
  reportPresence(
    deviceId: DeviceId | null,
    input: ReportPresenceInput,
  ): ReportPresenceOutput | Promise<ReportPresenceOutput>;
  getDevicePushStatus?(deviceId: DeviceId): DevicePushStatus;
}

export function requireAlertsService(
  service: AlertsRouterService | undefined,
): AlertsRouterService {
  if (service === undefined) {
    throw buildOrpcError("BACKEND_UNAVAILABLE", 503, {}, true, "retry_with_backoff");
  }
  return service;
}

function throwAlertsOrpcError(err: AlertsServiceError): never {
  if (err.code === "DEVICE_NOT_FOUND") {
    throw buildOrpcError(
      "DEVICE_NOT_FOUND",
      404,
      { deviceId: err.deviceId ?? "" },
      false,
      "verify_device_id",
    );
  }
  if (err.code === "PUSH_SUBSCRIPTION_NOT_FOUND") {
    throw buildOrpcError(
      "PUSH_SUBSCRIPTION_NOT_FOUND",
      404,
      { deviceId: err.deviceId ?? "" },
      false,
      "enable_push_subscription",
    );
  }
  throw buildOrpcError(
    "INVALID_INPUT",
    400,
    err.field !== undefined ? { field: err.field } : {},
    false,
    "fix_input",
  );
}

export async function runAlertsCall<T>(work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err: unknown) {
    if (err instanceof AlertsServiceError) {
      throwAlertsOrpcError(err);
    }
    throw err;
  }
}

export function attachDevicePushStatuses(
  listed: ListDevicesOutput,
  alertsService: AlertsRouterService | undefined,
): ListDevicesOutput {
  const getStatus = alertsService?.getDevicePushStatus?.bind(alertsService);
  if (getStatus === undefined) return listed;
  return {
    ...listed,
    devices: listed.devices.map((device) => ({
      ...device,
      push: getStatus(device.id),
    })),
  };
}
