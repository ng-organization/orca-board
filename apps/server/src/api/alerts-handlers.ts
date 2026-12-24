import type {
  ContractInputs,
  ContractOutputs,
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

export type ReportAlertOpenedRouterInput = ContractInputs["alerts"]["reportOpened"];
export type ReportAlertOpenedRouterOutput = ContractOutputs["alerts"]["reportOpened"];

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
  reportOpened?(
    deviceId: DeviceId | null,
    input: ReportAlertOpenedRouterInput,
  ): ReportAlertOpenedRouterOutput | Promise<ReportAlertOpenedRouterOutput>;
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

export function dispatchAlertOpened(
  service: AlertsRouterService | undefined,
  deviceId: DeviceId | null,
  input: ReportAlertOpenedRouterInput,
): Promise<ReportAlertOpenedRouterOutput> {
  const activeService = requireAlertsService(service);
  if (typeof activeService.reportOpened !== "function") {
    throw buildOrpcError("BACKEND_UNAVAILABLE", 503, {}, true, "retry_with_backoff");
  }
  return runAlertsCall(() => {
    if (typeof activeService.reportOpened !== "function") {
      throw buildOrpcError("BACKEND_UNAVAILABLE", 503, {}, true, "retry_with_backoff");
    }
    return activeService.reportOpened(deviceId, input);
  });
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
