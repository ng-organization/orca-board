import type {
  DeviceId,
  GetPushConfigOutput,
  ReportPresenceInput,
  ReportPresenceOutput,
  RotateVapidOutput,
  SendTestPushInput,
  SendTestPushOutput,
  SubscribePushInput,
  SubscribePushOutput,
  UnsubscribePushOutput,
} from "@orca-board/contract";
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
}

export function requireAlertsService(
  service: AlertsRouterService | undefined,
): AlertsRouterService {
  if (service === undefined) {
    throw buildOrpcError("BACKEND_UNAVAILABLE", 503, {}, true, "retry_with_backoff");
  }
  return service;
}
