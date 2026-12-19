import {
  containsEmailLikeText,
  recordEmailScrubHit,
  scanUnexpectedPropertiesForEmails,
  scrubNullableStringField,
  scrubRequiredStringField,
  type EmailScrubTracker,
} from "./quota-email-scrub.ts";
import {
  QuotaAccountIdSchema,
  QuotaPlanLabelSchema,
  QuotaStatusSchema,
  QuotaUnavailableReasonSchema,
  type QuotaAccount,
  type QuotaAccountId,
  type QuotaExtraPool,
  type QuotaPlanLabel,
  type QuotaUnavailableReason,
  type QuotaWindow,
} from "./quota-schemas.ts";

const KNOWN_ACCOUNT_KEYS = new Set([
  "accountId",
  "slotNumber",
  "shortName",
  "active",
  "disabled",
  "planLabel",
  "fiveHour",
  "sevenDay",
  "extraPools",
  "status",
  "unavailableReason",
  "dataUpdatedAt",
  "lastKnownAt",
  "retryAt",
]);
const KNOWN_POOL_KEYS = new Set(["poolKey", "label", "fiveHour", "sevenDay"]);
const MEASURED_WINDOW_KEYS = new Set(["status", "usedPct", "resetsAt"]);
const UNAVAILABLE_WINDOW_KEYS = new Set(["status", "reason"]);
const STATUS_ONLY_WINDOW_KEYS = new Set(["status"]);

interface SafeParseSchema<T> {
  readonly safeParse: (
    value: unknown,
  ) =>
    | { readonly success: true; readonly data: T }
    | { readonly success: false };
}

export function scrubSchemaField<T>(
  value: unknown,
  schema: SafeParseSchema<T>,
  fallback: T,
  fieldPath: string,
  tracker: EmailScrubTracker,
): T {
  if (typeof value === "string" && containsEmailLikeText(value)) {
    recordEmailScrubHit(tracker, fieldPath);
    return fallback;
  }
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : fallback;
}

export function scrubNullableReasonField(
  reason: unknown,
  fieldPath: string,
  tracker: EmailScrubTracker,
): QuotaUnavailableReason | null {
  if (reason === null || reason === undefined) {
    return null;
  }
  if (typeof reason === "string" && containsEmailLikeText(reason)) {
    recordEmailScrubHit(tracker, fieldPath);
    return null;
  }
  const parsed = QuotaUnavailableReasonSchema.safeParse(reason);
  return parsed.success ? parsed.data : null;
}

function scrubStatusField(
  status: unknown,
  fieldPath: string,
  tracker: EmailScrubTracker,
) {
  return scrubSchemaField(status, QuotaStatusSchema, "unavailable", fieldPath, tracker);
}

function scrubInvalidWindow(
  window: unknown,
  basePath: string,
  tracker: EmailScrubTracker,
): QuotaWindow {
  if (typeof window === "object" && window !== null) {
    const status: unknown = Reflect.get(window, "status");
    if (typeof status === "string" && containsEmailLikeText(status)) {
      recordEmailScrubHit(tracker, `${basePath}.status`);
    }
    scanUnexpectedPropertiesForEmails(window, STATUS_ONLY_WINDOW_KEYS, basePath, tracker);
  }
  return { status: "unavailable", reason: "parse_error" };
}

function scrubWindow(
  window: QuotaWindow,
  basePath: string,
  tracker: EmailScrubTracker,
): QuotaWindow {
  switch (window.status) {
    case "measured":
      scanUnexpectedPropertiesForEmails(window, MEASURED_WINDOW_KEYS, basePath, tracker);
      return {
        status: "measured",
        usedPct: window.usedPct,
        resetsAt: scrubNullableStringField(window.resetsAt, `${basePath}.resetsAt`, tracker),
      };
    case "unavailable":
      scanUnexpectedPropertiesForEmails(window, UNAVAILABLE_WINDOW_KEYS, basePath, tracker);
      return {
        status: "unavailable",
        reason: scrubSchemaField(
          window.reason,
          QuotaUnavailableReasonSchema,
          "parse_error",
          `${basePath}.reason`,
          tracker,
        ),
      };
    case "unlimited":
    case "not_reported":
      scanUnexpectedPropertiesForEmails(window, STATUS_ONLY_WINDOW_KEYS, basePath, tracker);
      return { status: window.status };
    default:
      return scrubInvalidWindow(window, basePath, tracker);
  }
}

function scrubExtraPool(
  pool: QuotaExtraPool,
  basePath: string,
  tracker: EmailScrubTracker,
): QuotaExtraPool {
  scanUnexpectedPropertiesForEmails(pool, KNOWN_POOL_KEYS, basePath, tracker);
  const poolKey = scrubRequiredStringField(
    pool.poolKey,
    "redacted",
    `${basePath}.poolKey`,
    tracker,
  );
  const fiveHour = scrubWindow(pool.fiveHour, `${basePath}.fiveHour`, tracker);
  const sevenDay = scrubWindow(pool.sevenDay, `${basePath}.sevenDay`, tracker);
  if (pool.label === undefined) {
    return { poolKey, fiveHour, sevenDay };
  }
  return {
    poolKey,
    label: scrubNullableStringField(pool.label, `${basePath}.label`, tracker),
    fiveHour,
    sevenDay,
  };
}

function scrubAccountIdField(
  accountId: unknown,
  fieldPath: string,
  tracker: EmailScrubTracker,
): QuotaAccountId {
  return scrubSchemaField(
    accountId,
    QuotaAccountIdSchema,
    "default",
    fieldPath,
    tracker,
  );
}

function scrubPlanLabelField(
  planLabel: unknown,
  fieldPath: string,
  tracker: EmailScrubTracker,
): QuotaPlanLabel | null {
  if (planLabel === null || planLabel === undefined) {
    return null;
  }
  if (typeof planLabel === "string" && containsEmailLikeText(planLabel)) {
    recordEmailScrubHit(tracker, fieldPath);
    return null;
  }
  const parsed = QuotaPlanLabelSchema.safeParse(planLabel);
  return parsed.success ? parsed.data : null;
}

export function scrubAccount(
  account: QuotaAccount,
  basePath: string,
  tracker: EmailScrubTracker,
): QuotaAccount {
  scanUnexpectedPropertiesForEmails(account, KNOWN_ACCOUNT_KEYS, basePath, tracker);
  return {
    accountId: scrubAccountIdField(account.accountId, `${basePath}.accountId`, tracker),
    slotNumber: account.slotNumber,
    shortName: scrubNullableStringField(account.shortName, `${basePath}.shortName`, tracker),
    active: account.active,
    disabled: account.disabled,
    planLabel: scrubPlanLabelField(account.planLabel, `${basePath}.planLabel`, tracker),
    fiveHour: scrubWindow(account.fiveHour, `${basePath}.fiveHour`, tracker),
    sevenDay: scrubWindow(account.sevenDay, `${basePath}.sevenDay`, tracker),
    extraPools: account.extraPools.map((pool, idx) =>
      scrubExtraPool(pool, `${basePath}.extraPools[${String(idx)}]`, tracker),
    ),
    status: scrubStatusField(account.status, `${basePath}.status`, tracker),
    unavailableReason: scrubNullableReasonField(
      account.unavailableReason,
      `${basePath}.unavailableReason`,
      tracker,
    ),
    dataUpdatedAt: scrubNullableStringField(
      account.dataUpdatedAt,
      `${basePath}.dataUpdatedAt`,
      tracker,
    ),
    lastKnownAt: scrubNullableStringField(
      account.lastKnownAt,
      `${basePath}.lastKnownAt`,
      tracker,
    ),
    retryAt: scrubNullableStringField(account.retryAt, `${basePath}.retryAt`, tracker),
  };
}
