import {
  scrubAccount,
  scrubNullableReasonField,
  scrubSchemaField,
} from "./quota-account-scrub.ts";
import {
  containsEmailLikeText,
  createEmailScrubTracker,
  replaceEmailLikeSubstrings,
  scanUnexpectedPropertiesForEmails,
  scrubBooleanField,
  scrubFiniteNumberField,
  scrubNullableStringField,
  scrubRequiredStringField,
  type EmailScrubTracker,
} from "./quota-email-scrub.ts";
import {
  QuotaProviderSchema,
  QuotaStatusSchema,
  type ListQuotaOutput,
  type QuotaProviderGroup,
} from "./quota-schemas.ts";

export { containsEmailLikeText, replaceEmailLikeSubstrings };

const KNOWN_OUTPUT_KEYS = new Set([
  "providers",
  "fetchedAt",
  "cacheTtlSeconds",
  "nextManualRefreshAt",
]);
const KNOWN_GROUP_KEYS = new Set([
  "provider",
  "status",
  "unavailableReason",
  "stale",
  "refreshErrorReason",
  "dataUpdatedAt",
  "lastKnownAt",
  "retryAt",
  "accounts",
]);

export interface QuotaEmailScrubResult {
  readonly output: ListQuotaOutput;
  readonly scrubbed: boolean;
  readonly hitCount: number;
  readonly scrubbedPaths: readonly string[];
}

function scrubProviderGroup(
  group: QuotaProviderGroup,
  basePath: string,
  tracker: EmailScrubTracker,
): QuotaProviderGroup {
  scanUnexpectedPropertiesForEmails(group, KNOWN_GROUP_KEYS, basePath, tracker);
  return {
    provider: scrubSchemaField(
      group.provider,
      QuotaProviderSchema,
      "claude_code",
      `${basePath}.provider`,
      tracker,
    ),
    status: scrubSchemaField(
      group.status,
      QuotaStatusSchema,
      "unavailable",
      `${basePath}.status`,
      tracker,
    ),
    unavailableReason: scrubNullableReasonField(
      group.unavailableReason,
      `${basePath}.unavailableReason`,
      tracker,
    ),
    ...(group.stale !== undefined
      ? { stale: scrubBooleanField(group.stale, false, `${basePath}.stale`, tracker) }
      : {}),
    ...(group.refreshErrorReason !== undefined
      ? { refreshErrorReason: scrubNullableReasonField(group.refreshErrorReason, `${basePath}.refreshErrorReason`, tracker) }
      : {}),
    dataUpdatedAt: scrubNullableStringField(group.dataUpdatedAt, `${basePath}.dataUpdatedAt`, tracker),
    ...(group.lastKnownAt !== undefined
      ? { lastKnownAt: scrubNullableStringField(group.lastKnownAt, `${basePath}.lastKnownAt`, tracker) }
      : {}),
    ...(group.retryAt !== undefined
      ? { retryAt: scrubNullableStringField(group.retryAt, `${basePath}.retryAt`, tracker) }
      : {}),
    accounts: group.accounts.map((account, idx) =>
      scrubAccount(account, `${basePath}.accounts[${String(idx)}]`, tracker),
    ),
  };
}

/**
 * Recursively inspects every string field in a `ListQuotaOutput` payload,
 * clearing any email-like text and returning a scrub report containing only
 * counts, boolean flag, and field paths (never raw email text).
 */
export function scrubEmailFromQuotaOutput(
  output: ListQuotaOutput,
): QuotaEmailScrubResult {
  const tracker = createEmailScrubTracker();
  scanUnexpectedPropertiesForEmails(output, KNOWN_OUTPUT_KEYS, "", tracker);
  const scrubbedOutput: ListQuotaOutput = {
    providers: output.providers.map((group, idx) =>
      scrubProviderGroup(group, `providers[${String(idx)}]`, tracker),
    ),
    fetchedAt: scrubRequiredStringField(
      output.fetchedAt,
      "1970-01-01T00:00:00Z",
      "fetchedAt",
      tracker,
    ),
    cacheTtlSeconds: scrubFiniteNumberField(
      output.cacheTtlSeconds,
      180,
      "cacheTtlSeconds",
      tracker,
    ),
    nextManualRefreshAt: scrubNullableStringField(
      output.nextManualRefreshAt,
      "nextManualRefreshAt",
      tracker,
    ),
  };
  return {
    output: scrubbedOutput,
    scrubbed: tracker.hitCount > 0,
    hitCount: tracker.hitCount,
    scrubbedPaths: tracker.scrubbedPaths,
  };
}
