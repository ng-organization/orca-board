import { z } from "zod";
import { IsoTimestampSchema } from "../shared/identifiers.ts";

/**
 * Neutral default VAPID `sub` claim verified against Apple Web Push (201, #83).
 * Never use personal emails or `.ts.net` hostnames here (ADR 0016).
 */
export const DEFAULT_VAPID_SUBJECT = "https://github.com/ng-technology-llc/orca-board";

/**
 * Canonical allowlist patterns for standard browser push services (ADR 0016).
 * Enforced on both subscription registration and outbound delivery to block SSRF.
 */
export const ALLOWED_PUSH_ENDPOINT_HOSTS = [
  "web.push.apple.com",
  "*.push.apple.com",
  "fcm.googleapis.com",
  "android.googleapis.com",
  "updates.push.services.mozilla.com",
  "*.push.services.mozilla.com",
  "*.notify.windows.com",
] as const;

const MAX_PUSH_ENDPOINT_LENGTH = 2048;
const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const IPV4_LITERAL_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/u;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/u;
const DISALLOWED_HOST_SUFFIXES = [".local", ".ts.net", ".invalid"] as const;

function hasValidDnsLabels(hostname: string): boolean {
  if (hostname.length === 0 || hostname.length > 253) return false;
  if (hostname.startsWith("[") || hostname.endsWith(".")) return false;
  if (IPV4_LITERAL_PATTERN.test(hostname)) return false;
  const labels = hostname.split(".");
  return labels.length >= 2 && labels.every((label) => DNS_LABEL_PATTERN.test(label));
}

function isAllowedPushHostname(hostname: string): boolean {
  if (hostname === "localhost" || !hasValidDnsLabels(hostname)) return false;
  if (DISALLOWED_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) return false;
  if (hostname === "web.push.apple.com" || hostname.endsWith(".push.apple.com")) return true;
  if (hostname === "fcm.googleapis.com" || hostname === "android.googleapis.com") return true;
  if (
    hostname === "updates.push.services.mozilla.com" ||
    hostname.endsWith(".push.services.mozilla.com")
  ) {
    return true;
  }
  return hostname.endsWith(".notify.windows.com");
}

/**
 * Validates that a browser push subscription endpoint is strictly an `https://`
 * URL with canonical origin (no userinfo, no explicit non-443 or redundant port)
 * targeting one of the standard browser push service domains.
 */
export function isAllowedPushEndpointUrl(rawUrl: string): boolean {
  if (rawUrl.length === 0 || rawUrl.length > MAX_PUSH_ENDPOINT_LENGTH) return false;
  if (rawUrl.trim() !== rawUrl || /[\s\p{Cc}\p{Cf}]/u.test(rawUrl)) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (err: unknown) {
    if (err instanceof TypeError) return false;
    throw err;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username !== "" || parsed.password !== "" || parsed.port !== "") return false;
  if (rawUrl !== parsed.origin && !rawUrl.startsWith(`${parsed.origin}/`)) return false;
  return isAllowedPushHostname(parsed.hostname.toLowerCase());
}

export const PushEndpointUrlSchema = z
  .string()
  .min(12)
  .max(MAX_PUSH_ENDPOINT_LENGTH)
  .refine(
    isAllowedPushEndpointUrl,
    "push endpoint must be a canonical https:// URL on an allowed browser push service host",
  );
export type PushEndpointUrl = z.infer<typeof PushEndpointUrlSchema>;

export const PushClientKindSchema = z.enum(["mobile", "desktop"]);
export type PushClientKind = z.infer<typeof PushClientKindSchema>;

export const VapidPublicKeySchema = z
  .string()
  .min(16)
  .max(128)
  .regex(BASE64URL_PATTERN, "vapidPublicKey must be an unpadded base64url string");
export type VapidPublicKey = z.infer<typeof VapidPublicKeySchema>;

export const PushSubscriptionKeysSchema = z.strictObject({
  p256dh: z
    .string()
    .min(16)
    .max(128)
    .regex(BASE64URL_PATTERN, "p256dh must be an unpadded base64url string"),
  auth: z
    .string()
    .min(16)
    .max(64)
    .regex(BASE64URL_PATTERN, "auth must be an unpadded base64url string"),
});
export type PushSubscriptionKeys = z.infer<typeof PushSubscriptionKeysSchema>;

export const PUSH_DELIVERY_STATUSES = ["ok", "expired", "failed"] as const;
export const PushDeliveryStatusSchema = z.enum(PUSH_DELIVERY_STATUSES);
export type PushDeliveryStatus = z.infer<typeof PushDeliveryStatusSchema>;

export const DevicePushStatusSchema = z.strictObject({
  subscribed: z.boolean(),
  vapidPublicKeyMatches: z.boolean(),
  lastPushStatus: PushDeliveryStatusSchema.nullable(),
  lastPushAt: IsoTimestampSchema.nullable(),
  lastSuccessAt: IsoTimestampSchema.nullable(),
  consecutiveFailures: z.number().int().nonnegative(),
  needsReenableAlert: z.boolean(),
  staleReminderSuggested: z.boolean(),
});
export type DevicePushStatus = z.infer<typeof DevicePushStatusSchema>;
