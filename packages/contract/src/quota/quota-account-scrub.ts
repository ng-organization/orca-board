import {
  containsEmailLikeText,
  recordEmailScrubHit,
  scanUnexpectedPropertiesForEmails,
  scanUnknownNodeForEmails,
  scrubBooleanField,
  scrubFiniteNumberField,
  scrubNullableNumberField,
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
  if (parsed.success) {
    return parsed.data;
  }
  scanUnknownNodeForEmails(value, fieldPath, tracker);
  return fallback;
}

export function scrubNullableReasonField(
  reason: unknown,
  fieldPath: string,
  tracker: EmailScrubTracker,
): QuotaUnavailableReason | null {
  if (reason === null || reason === undefined) {
    return null;
  }
  return scrubSchemaField(
    reason,
    QuotaUnavailableReasonSchema,
    null,
    fieldPath,
    tracker,
  );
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
  scanUnknownNodeForEmails(window, basePath, tracker);
  return { status: "unavailable", reason: "parse_error" };
}

export function scrubWindow(
  window: unknown,
  basePath: string,
  tracker: EmailScrubTracker,
): QuotaWindow {
  if (typeof window !== "object" || window === null || Array.isArray(window)) {
    scanUnknownNodeForEmails(window, basePath, tracker);
    return { status: "unavailable", reason: "parse_error" };
  }
  const status: unknown = Reflect.get(window, "status");
  switch (status) {
    case "measured":
      scanUnexpectedPropertiesForEmails(window, MEASURED_WINDOW_KEYS, basePath, tracker);
      return {
        status: "measured",
        usedPct: scrubFiniteNumberField(
          Reflect.get(window, "usedPct"),
          0,
          `${basePath}.usedPct`,
          tracker,
        ),
        resetsAt: scrubNullableStringField(
          Reflect.get(window, "resetsAt"),
          `${basePath}.resetsAt`,
          tracker,
        ),
      };
    case "unavailable":
      scanUnexpectedPropertiesForEmails(window, UNAVAILABLE_WINDOW_KEYS, basePath, tracker);
      return {
        status: "unavailable",
        reason: scrubSchemaField(
          Reflect.get(window, "reason"),
          QuotaUnavailableReasonSchema,
          "parse_error",
          `${basePath}.reason`,
          tracker,
        ),
      };
    case "unlimited":
    case "not_reported":
      scanUnexpectedPropertiesForEmails(window, STATUS_ONLY_WINDOW_KEYS, basePath, tracker);
      return { status };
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

export function scrubAccountIdField(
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
  return scrubSchemaField(
    planLabel,
    QuotaPlanLabelSchema,
    null,
    fieldPath,
    tracker,
  );
}

export function scrubAccount(
  account: QuotaAccount,
  basePath: string,
  tracker: EmailScrubTracker,
): QuotaAccount {
  scanUnexpectedPropertiesForEmails(account, KNOWN_ACCOUNT_KEYS, basePath, tracker);
  return {
    accountId: scrubAccountIdField(account.accountId, `${basePath}.accountId`, tracker),
    slotNumber: scrubNullableNumberField(
      account.slotNumber,
      `${basePath}.slotNumber`,
      tracker,
    ),
    shortName: scrubNullableStringField(account.shortName, `${basePath}.shortName`, tracker),
    active: scrubBooleanField(account.active, false, `${basePath}.active`, tracker),
    disabled: scrubBooleanField(account.disabled, false, `${basePath}.disabled`, tracker),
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
