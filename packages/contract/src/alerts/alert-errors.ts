import type { ErrorMap } from "@orpc/contract";
import { z } from "zod";
import { DeviceIdSchema } from "../shared/identifiers.ts";

export const ALERTS_ERROR_CODES = ["PUSH_SUBSCRIPTION_NOT_FOUND"] as const;
export type AlertsErrorCode = (typeof ALERTS_ERROR_CODES)[number];

export const ALERTS_AI_HINT_CODES = ["enable_push_subscription"] as const;
export type AlertsAiHintCode = (typeof ALERTS_AI_HINT_CODES)[number];

export const ALERTS_ERROR_MESSAGE_I18N_KEYS = {
  PUSH_SUBSCRIPTION_NOT_FOUND: "errors.message.push_subscription_not_found",
} as const satisfies Readonly<Record<AlertsErrorCode, `errors.message.${string}`>>;

export const ALERTS_AI_HINT_I18N_KEYS = {
  enable_push_subscription: "errors.hint.enable_push_subscription",
} as const satisfies Readonly<Record<AlertsAiHintCode, `errors.hint.${string}`>>;

export const ALERTS_ERROR_EXIT_CATEGORIES = {
  PUSH_SUBSCRIPTION_NOT_FOUND: "error",
} as const;

export const PushSubscriptionNotFoundErrorDataSchema = z.strictObject({
  params: z.strictObject({
    deviceId: DeviceIdSchema,
  }),
  retryable: z.literal(false),
  aiHint: z.literal("enable_push_subscription"),
});

export const PUSH_SUBSCRIPTION_NOT_FOUND_ERROR = {
  PUSH_SUBSCRIPTION_NOT_FOUND: {
    status: 404,
    message: "PUSH_SUBSCRIPTION_NOT_FOUND",
    data: PushSubscriptionNotFoundErrorDataSchema,
  },
} as const satisfies ErrorMap;
