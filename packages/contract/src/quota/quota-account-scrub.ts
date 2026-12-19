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
const KNOWN_WINDOW_KEYS = new Set(["status", "usedPct", "resetsAt", "reason"]);

function scrubReasonField(
  reason: unknown,
  fallback: QuotaUnavailableReason,
  fieldPath: string,
  tracker: EmailScrubTracker,
): QuotaUnavailableReason {
  if (typeof reason === "string" && containsEmailLikeText(reason)) {
    recordEmailScrubHit(tracker, fieldPath);
    return fallback;
  }
  const parsed = QuotaUnavailableReasonSchema.safeParse(reason);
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

function scrubWindow(
  window: QuotaWindow,
  basePath: string,
  tracker: EmailScrubTracker,
): QuotaWindow {
  scanUnexpectedPropertiesForEmails(
    window,
    KNOWN_WINDOW_KEYS,
    basePath,
    tracker,
  );
  switch (window.status) {
    case "measured":
      return {
        status: "measured",
        usedPct: window.usedPct,
        resetsAt: scrubNullableStringField(
          window.resetsAt,
          `${basePath}.resetsAt`,
          tracker,
        ),
      };
    case "unavailable":
      return {
        status: "unavailable",
        reason: scrubReasonField(
          window.reason,
          "parse_error",
          `${basePath}.reason`,
          tracker,
        ),
      };
    case "unlimited":
      return { status: "unlimited" };
    case "not_reported":
      return { status: "not_reported" };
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
  if (typeof accountId === "string" && containsEmailLikeText(accountId)) {
    recordEmailScrubHit(tracker, fieldPath);
    return "default";
  }
  const parsed = QuotaAccountIdSchema.safeParse(accountId);
  return parsed.success ? parsed.data : "default";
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
  scanUnexpectedPropertiesForEmails(
    account,
    KNOWN_ACCOUNT_KEYS,
    basePath,
    tracker,
  );
  return {
    accountId: scrubAccountIdField(
      account.accountId,
      `${basePath}.accountId`,
      tracker,
    ),
    slotNumber: account.slotNumber,
    shortName: scrubNullableStringField(
      account.shortName,
      `${basePath}.shortName`,
      tracker,
    ),
    active: account.active,
    disabled: account.disabled,
    planLabel: scrubPlanLabelField(
      account.planLabel,
      `${basePath}.planLabel`,
      tracker,
    ),
    fiveHour: scrubWindow(account.fiveHour, `${basePath}.fiveHour`, tracker),
    sevenDay: scrubWindow(account.sevenDay, `${basePath}.sevenDay`, tracker),
    extraPools: account.extraPools.map((pool, idx) =>
      scrubExtraPool(pool, `${basePath}.extraPools[${String(idx)}]`, tracker),
    ),
    status: account.status,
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
    retryAt: scrubNullableStringField(
      account.retryAt,
      `${basePath}.retryAt`,
      tracker,
    ),
  };
}
