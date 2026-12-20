import { z } from "zod";
import { QuestionIdSchema } from "../questions/question-identifiers.ts";
import {
  AgentIdSchema,
  DeviceIdSchema,
  DeviceNameSchema,
  EventSeqSchema,
  IsoTimestampSchema,
  MAX_AGENT_NAME_LENGTH,
  ProjectIdSchema,
} from "../shared/identifiers.ts";
import {
  AgentProviderSchema,
  AgentStatusSchema,
  WaitingKindSchema,
} from "../shared/vocabulary.ts";
import { VapidPublicKeySchema } from "./push-schemas.ts";

export const ALERT_EVENT_KINDS = [
  "alert_triggered",
  "vapid_rotated",
  "push_delivery_alert",
] as const;

export const AlertSeveritySchema = z.enum(["waiting", "error", "new_reply"]);
export type AlertSeverity = z.infer<typeof AlertSeveritySchema>;

export const AlertUnreadCountsSchema = z.strictObject({
  total: z.number().int().nonnegative(),
  waiting: z.number().int().nonnegative(),
  error: z.number().int().nonnegative(),
  newReply: z.number().int().nonnegative(),
});
export type AlertUnreadCounts = z.infer<typeof AlertUnreadCountsSchema>;

export const AlertTriggeredItemSchema = z.strictObject({
  agentId: AgentIdSchema,
  agentName: z.string().min(1).max(MAX_AGENT_NAME_LENGTH),
  provider: AgentProviderSchema,
  projectId: ProjectIdSchema,
  projectName: z.string().min(1).max(200),
  status: AgentStatusSchema,
  waitingKind: WaitingKindSchema.nullable(),
  questionId: QuestionIdSchema.nullable(),
});
export type AlertTriggeredItem = z.infer<typeof AlertTriggeredItemSchema>;

/**
 * Ephemeral alert event emitted on the shared board SSE stream (ADR 0016).
 * Does not advance durable `seq`.
 */
export const AlertTriggeredEventSchema = z.strictObject({
  kind: z.literal("alert_triggered"),
  seq: EventSeqSchema,
  serverTime: IsoTimestampSchema,
  tag: z.string().min(1).max(200),
  severity: AlertSeveritySchema,
  waitingKind: WaitingKindSchema.nullable(),
  merged: z.boolean(),
  agentCount: z.number().int().min(1),
  items: z.array(AlertTriggeredItemSchema).min(1),
  unreadCounts: AlertUnreadCountsSchema,
});
export type AlertTriggeredEvent = z.infer<typeof AlertTriggeredEventSchema>;

/**
 * Ephemeral event telling open boards to re-subscribe immediately after VAPID rotation.
 * Does not advance durable `seq`.
 */
export const VapidRotatedEventSchema = z.strictObject({
  kind: z.literal("vapid_rotated"),
  seq: EventSeqSchema,
  serverTime: IsoTimestampSchema,
  vapidPublicKey: VapidPublicKeySchema,
});
export type VapidRotatedEvent = z.infer<typeof VapidRotatedEventSchema>;

export const PushDeliveryAlertReasonSchema = z.enum([
  "expired",
  "consecutive_failures",
]);
export type PushDeliveryAlertReason = z.infer<typeof PushDeliveryAlertReasonSchema>;

/**
 * Ephemeral warning emitted when a paired device push subscription expires or hits
 * consecutive delivery failures. Does not advance durable `seq`.
 */
export const PushDeliveryAlertEventSchema = z.strictObject({
  kind: z.literal("push_delivery_alert"),
  seq: EventSeqSchema,
  serverTime: IsoTimestampSchema,
  deviceId: DeviceIdSchema,
  deviceName: DeviceNameSchema,
  reason: PushDeliveryAlertReasonSchema,
  consecutiveFailures: z.number().int().nonnegative(),
});
export type PushDeliveryAlertEvent = z.infer<typeof PushDeliveryAlertEventSchema>;
