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

export const ALERT_NAVIGATION_PARAMS = {
  agent: "agent",
  focus: "focus",
  question: "question",
} as const;

export interface AlertNavigationTarget {
  readonly agentId: string;
  readonly focus: AlertSeverity;
  readonly questionId: string | null;
}

function tryParseUrl(raw: string, base?: string): URL | null {
  try {
    return base === undefined ? new URL(raw) : new URL(raw, base);
  } catch (err: unknown) {
    if (err instanceof TypeError) {
      return null;
    }
    throw err;
  }
}

function isHttpProtocol(protocol: string): boolean {
  return protocol === "http:" || protocol === "https:";
}

function parseOptionalQuestionId(rawQuestion: string | null): string | null {
  if (rawQuestion === null) {
    return null;
  }
  const parsed = QuestionIdSchema.safeParse(rawQuestion);
  return parsed.success ? parsed.data : null;
}

export function parseAlertNavigationUrl(
  rawUrl: string,
  origin: string,
): AlertNavigationTarget | null {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const originUrl = tryParseUrl(origin);
  if (originUrl === null || !isHttpProtocol(originUrl.protocol)) {
    return null;
  }
  const parsed = tryParseUrl(trimmed, originUrl.origin);
  if (
    parsed === null ||
    parsed.origin !== originUrl.origin ||
    parsed.protocol !== originUrl.protocol ||
    parsed.pathname !== "/"
  ) {
    return null;
  }
  const parsedAgent = AgentIdSchema.safeParse(parsed.searchParams.get(ALERT_NAVIGATION_PARAMS.agent));
  if (!parsedAgent.success) {
    return null;
  }
  const parsedFocus = AlertSeveritySchema.safeParse(
    parsed.searchParams.get(ALERT_NAVIGATION_PARAMS.focus),
  );
  if (!parsedFocus.success) {
    return null;
  }
  const questionId = parseOptionalQuestionId(
    parsed.searchParams.get(ALERT_NAVIGATION_PARAMS.question),
  );
  return {
    agentId: parsedAgent.data,
    focus: parsedFocus.data,
    questionId,
  };
}

export function buildAlertNavigationUrl(target: AlertNavigationTarget): string {
  const agentId = AgentIdSchema.parse(target.agentId);
  const focus = AlertSeveritySchema.parse(target.focus);
  const params = new URLSearchParams();
  params.set(ALERT_NAVIGATION_PARAMS.agent, agentId);
  params.set(ALERT_NAVIGATION_PARAMS.focus, focus);
  if (target.questionId !== null) {
    params.set(ALERT_NAVIGATION_PARAMS.question, QuestionIdSchema.parse(target.questionId));
  }
  return `/?${params.toString()}`;
}
