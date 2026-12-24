import { z } from "zod";
import { DEVICE_NOT_FOUND_ERROR } from "../api-definition/errors.ts";
import { defineProcedure } from "../api-definition/procedure.ts";
import { DeviceIdSchema, IsoTimestampSchema } from "../shared/identifiers.ts";
import { PUSH_SUBSCRIPTION_NOT_FOUND_ERROR } from "./alert-errors.ts";
import {
  AlertTriggeredEventSchema,
  PushDeliveryAlertEventSchema,
  VapidRotatedEventSchema,
} from "./alert-events.ts";
import {
  DevicePushStatusSchema,
  PushClientKindSchema,
  PushDeliveryStatusSchema,
  PushEndpointUrlSchema,
  PushSubscriptionKeysSchema,
  VapidPublicKeySchema,
} from "./push-schemas.ts";

const OWNER_ONLY_ACCESS = {
  auth: "bearer",
  allowedIdentities: ["owner"],
} as const;

export const GetPushConfigOutputSchema = z.strictObject({
  vapidPublicKey: VapidPublicKeySchema,
  subject: z.string().min(1).max(512),
  allowedEndpointHosts: z.array(z.string().min(1)),
});
export type GetPushConfigOutput = z.infer<typeof GetPushConfigOutputSchema>;

export const SubscribePushInputSchema = z.strictObject({
  endpoint: PushEndpointUrlSchema,
  keys: PushSubscriptionKeysSchema,
  clientKind: PushClientKindSchema.optional(),
});
export type SubscribePushInput = z.infer<typeof SubscribePushInputSchema>;

export const SubscribePushOutputSchema = z.strictObject({
  deviceId: DeviceIdSchema,
  subscribedAt: IsoTimestampSchema,
  vapidPublicKey: VapidPublicKeySchema,
});
export type SubscribePushOutput = z.infer<typeof SubscribePushOutputSchema>;

export const UnsubscribePushOutputSchema = z.strictObject({
  deviceId: DeviceIdSchema,
  unsubscribed: z.boolean(),
});
export type UnsubscribePushOutput = z.infer<typeof UnsubscribePushOutputSchema>;

export const SendTestPushInputSchema = z.strictObject({
  deviceId: DeviceIdSchema,
});
export type SendTestPushInput = z.infer<typeof SendTestPushInputSchema>;

export const SendTestPushOutputSchema = z.strictObject({
  deviceId: DeviceIdSchema,
  status: PushDeliveryStatusSchema,
  httpStatus: z.number().int().min(100).max(599).nullable(),
  attemptedAt: IsoTimestampSchema,
  reason: z.string().max(500).nullable(),
});
export type SendTestPushOutput = z.infer<typeof SendTestPushOutputSchema>;

export const RotateVapidOutputSchema = z.strictObject({
  vapidPublicKey: VapidPublicKeySchema,
  rotatedAt: IsoTimestampSchema,
  invalidatedSubscriptions: z.number().int().nonnegative(),
});
export type RotateVapidOutput = z.infer<typeof RotateVapidOutputSchema>;

export const ServiceWorkerVersionSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/\S/u, "swVersion must not be blank");

export const ReportPresenceInputSchema = z.strictObject({
  visible: z.boolean(),
  interactedAt: IsoTimestampSchema.optional(),
  swVersion: ServiceWorkerVersionSchema.optional(),
});
export type ReportPresenceInput = z.infer<typeof ReportPresenceInputSchema>;

export const ReportPresenceOutputSchema = z.strictObject({
  serverTime: IsoTimestampSchema,
  pushSuppressed: z.boolean(),
  suppressUntil: IsoTimestampSchema.nullable(),
});
export type ReportPresenceOutput = z.infer<typeof ReportPresenceOutputSchema>;

export const getPushConfigProcedure = defineProcedure({
  method: "GET",
  path: "/alerts/push/config",
  summary: "Get Web Push VAPID public key and allowed endpoint hosts",
  description:
    "Owner-only endpoint returning the active VAPID public key, neutral subject claim, and allowlisted browser push service hosts.",
  tags: ["alerts"],
  access: OWNER_ONLY_ACCESS,
  cli: { exposeToAiCli: false },
}).output(GetPushConfigOutputSchema);

export const subscribePushProcedure = defineProcedure({
  method: "POST",
  path: "/alerts/push/subscribe",
  summary: "Register or update the calling device Web Push subscription",
  description:
    "Owner-only endpoint storing a browser push subscription bound to the calling paired device. Strictly allowlists standard push service HTTPS endpoints to prevent SSRF.",
  tags: ["alerts"],
  access: OWNER_ONLY_ACCESS,
  cli: { exposeToAiCli: false },
})
  .input(SubscribePushInputSchema)
  .output(SubscribePushOutputSchema);

export const unsubscribePushProcedure = defineProcedure({
  method: "DELETE",
  path: "/alerts/push/subscribe",
  summary: "Remove the calling device Web Push subscription",
  description:
    "Owner-only endpoint removing the Web Push subscription associated with the calling paired device.",
  tags: ["alerts"],
  access: OWNER_ONLY_ACCESS,
  cli: { exposeToAiCli: false },
}).output(UnsubscribePushOutputSchema);

export const sendTestPushProcedure = defineProcedure({
  method: "POST",
  path: "/alerts/push/test",
  summary: "Send a test Web Push alert to a paired device",
  description:
    "Owner-only endpoint sending a test encrypted Web Push message to verify delivery health for a paired device.",
  tags: ["alerts"],
  access: OWNER_ONLY_ACCESS,
  cli: { exposeToAiCli: false },
})
  .errors({
    ...DEVICE_NOT_FOUND_ERROR,
    ...PUSH_SUBSCRIPTION_NOT_FOUND_ERROR,
  })
  .input(SendTestPushInputSchema)
  .output(SendTestPushOutputSchema);

export const rotateVapidProcedure = defineProcedure({
  method: "POST",
  path: "/alerts/push/rotate-vapid",
  summary: "Rotate VAPID key pair and invalidate all push subscriptions",
  description:
    "Owner-only endpoint (exposed to owner CLI as orca alerts rotate-vapid) that rotates the backend VAPID key pair, clears existing push subscriptions, and broadcasts vapid_rotated over SSE.",
  tags: ["alerts"],
  access: OWNER_ONLY_ACCESS,
  cli: { exposeToAiCli: false, exposeToOwnerCli: true },
}).output(RotateVapidOutputSchema);

export const reportPresenceProcedure = defineProcedure({
  method: "POST",
  path: "/alerts/presence",
  summary: "Report board foreground visibility and recent interaction time",
  description:
    "Owner-only endpoint used by open boards so the backend suppresses phone Web Push alerts while any paired device is actively viewing the board.",
  tags: ["alerts"],
  access: OWNER_ONLY_ACCESS,
  cli: { exposeToAiCli: false },
})
  .input(ReportPresenceInputSchema)
  .output(ReportPresenceOutputSchema);

export const ALERTS_COMMON_SCHEMAS = {
  DevicePushStatus: { schema: DevicePushStatusSchema },
  PushSubscriptionKeys: { schema: PushSubscriptionKeysSchema },
  GetPushConfigOutput: { schema: GetPushConfigOutputSchema },
  SubscribePushInput: { schema: SubscribePushInputSchema },
  SubscribePushOutput: { schema: SubscribePushOutputSchema },
  UnsubscribePushOutput: { schema: UnsubscribePushOutputSchema },
  SendTestPushInput: { schema: SendTestPushInputSchema },
  SendTestPushOutput: { schema: SendTestPushOutputSchema },
  RotateVapidOutput: { schema: RotateVapidOutputSchema },
  ReportPresenceInput: { schema: ReportPresenceInputSchema },
  ReportPresenceOutput: { schema: ReportPresenceOutputSchema },
  AlertTriggeredEvent: { schema: AlertTriggeredEventSchema },
  VapidRotatedEvent: { schema: VapidRotatedEventSchema },
  PushDeliveryAlertEvent: { schema: PushDeliveryAlertEventSchema },
} as const;
