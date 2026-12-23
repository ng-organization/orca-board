import { AgentIdSchema } from "../shared/identifiers.ts";
import { AgentProviderSchema } from "../shared/vocabulary.ts";
import {
  scrubAccount,
  scrubAccountIdField,
  scrubNullableReasonField,
  scrubSchemaField,
  scrubWindow,
} from "./quota-account-scrub.ts";
import {
  containsEmailLikeText,
  containsQuotaLeakText,
  createEmailScrubTracker,
  replaceEmailLikeSubstrings,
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
  AgentQuotaSourceSchema,
  AgentQuotaStatusSchema,
  AgentQuotaUnavailableReasonSchema,
  QuotaProviderSchema,
  QuotaStatusSchema,
  type AgentQuotaSource,
  type GetAgentQuotaOutput,
  type ListQuotaOutput,
  type QuotaProviderGroup,
} from "./quota-schemas.ts";
import {
  QuotaRecommendedToolSchema,
  type QuotaRecommendedTool,
} from "./quota-tool-schemas.ts";

export { containsEmailLikeText, containsQuotaLeakText, replaceEmailLikeSubstrings };

const FALLBACK_AGENT_ID = AgentIdSchema.parse("m1:redacted");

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
  "recommendedTool",
  "accounts",
]);
const KNOWN_RECOMMENDED_TOOL_KEYS = new Set(["toolName", "installCommand"]);

function scrubRecommendedTool(
  value: unknown,
  fieldPath: string,
  tracker: EmailScrubTracker,
): QuotaRecommendedTool | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    scanUnknownNodeForEmails(value, fieldPath, tracker);
    return null;
  }
  scanUnexpectedPropertiesForEmails(value, KNOWN_RECOMMENDED_TOOL_KEYS, fieldPath, tracker);
  const toolName = scrubNullableStringField(
    Reflect.get(value, "toolName"),
    `${fieldPath}.toolName`,
    tracker,
  );
  const installCommand = scrubNullableStringField(
    Reflect.get(value, "installCommand"),
    `${fieldPath}.installCommand`,
    tracker,
  );
  if (toolName === null || installCommand === null) {
    return null;
  }
  const parsed = QuotaRecommendedToolSchema.safeParse({ toolName, installCommand });
  return parsed.success ? parsed.data : null;
}

export interface QuotaEmailScrubResult {
  readonly output: ListQuotaOutput;
  readonly scrubbed: boolean;
  readonly hitCount: number;
  readonly scrubbedPaths: readonly string[];
}

function scrubOptionalGroupFields(
  group: QuotaProviderGroup,
  basePath: string,
  tracker: EmailScrubTracker,
): Partial<QuotaProviderGroup> {
  return {
    ...(group.stale !== undefined
      ? { stale: scrubBooleanField(group.stale, false, `${basePath}.stale`, tracker) }
      : {}),
    ...(group.refreshErrorReason !== undefined
      ? {
          refreshErrorReason: scrubNullableReasonField(
            group.refreshErrorReason,
            `${basePath}.refreshErrorReason`,
            tracker,
          ),
        }
      : {}),
    ...(group.lastKnownAt !== undefined
      ? {
          lastKnownAt: scrubNullableStringField(
            group.lastKnownAt,
            `${basePath}.lastKnownAt`,
            tracker,
          ),
        }
      : {}),
    ...(group.retryAt !== undefined
      ? { retryAt: scrubNullableStringField(group.retryAt, `${basePath}.retryAt`, tracker) }
      : {}),
    ...(group.recommendedTool !== undefined
      ? {
          recommendedTool: scrubRecommendedTool(
            group.recommendedTool,
            `${basePath}.recommendedTool`,
            tracker,
          ),
        }
      : {}),
  };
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
    ...scrubOptionalGroupFields(group, basePath, tracker),
    dataUpdatedAt: scrubNullableStringField(
      group.dataUpdatedAt,
      `${basePath}.dataUpdatedAt`,
      tracker,
    ),
    accounts: group.accounts.map((account, idx) =>
      scrubAccount(account, `${basePath}.accounts[${String(idx)}]`, tracker),
    ),
  };
}

/**
 * Recursively inspects every string field in a `ListQuotaOutput` payload,
 * clearing any email-like text or unscrubbed home path and returning a report
 * containing only counts, boolean flag, and field paths (never raw leak text).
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

const KNOWN_AGENT_QUOTA_OUTPUT_KEYS = new Set([
  "agentId",
  "provider",
  "status",
  "unavailableReason",
  "accountId",
  "slotNumber",
  "shortName",
  "poolKey",
  "fiveHour",
  "sevenDay",
  "hasHighUsage",
  "dataUpdatedAt",
  "stale",
  "fetchedAt",
  "source",
  "staleAt",
]);

export interface AgentQuotaEmailScrubResult {
  readonly output: GetAgentQuotaOutput;
  readonly scrubbed: boolean;
  readonly hitCount: number;
  readonly scrubbedPaths: readonly string[];
}

function scrubNullableAgentQuotaSource(
  source: unknown,
  fieldPath: string,
  tracker: EmailScrubTracker,
): AgentQuotaSource | null {
  if (source === null || source === undefined) {
    return null;
  }
  return scrubSchemaField(source, AgentQuotaSourceSchema, null, fieldPath, tracker);
}

/** Status and reason are scrubbed together: whatever gets cleared, "unavailable" still says why and the others never carry a reason. */
function scrubAgentQuotaOutcome(
  output: GetAgentQuotaOutput,
  tracker: EmailScrubTracker,
): Pick<GetAgentQuotaOutput, "status" | "unavailableReason"> {
  const status = scrubSchemaField(output.status, AgentQuotaStatusSchema, "unavailable", "status", tracker);
  const reason = output.unavailableReason === null
    ? null
    : scrubSchemaField(output.unavailableReason, AgentQuotaUnavailableReasonSchema, null, "unavailableReason", tracker);
  return { status, unavailableReason: status === "unavailable" ? (reason ?? "no_data") : null };
}

/**
 * Inspects every string field and unexpected property in a `GetAgentQuotaOutput`
 * payload, clearing any email-like text or unscrubbed home directory path and
 * returning counts and field paths (never raw leak text).
 */
export function scrubEmailFromAgentQuotaOutput(
  output: GetAgentQuotaOutput,
): AgentQuotaEmailScrubResult {
  const tracker = createEmailScrubTracker();
  scanUnexpectedPropertiesForEmails(output, KNOWN_AGENT_QUOTA_OUTPUT_KEYS, "", tracker);
  const scrubbedOutput: GetAgentQuotaOutput = {
    agentId: scrubSchemaField(output.agentId, AgentIdSchema, FALLBACK_AGENT_ID, "agentId", tracker),
    provider: scrubSchemaField(output.provider, AgentProviderSchema, "other", "provider", tracker),
    ...scrubAgentQuotaOutcome(output, tracker),
    accountId:
      output.accountId !== null
        ? scrubAccountIdField(output.accountId, "accountId", tracker)
        : null,
    slotNumber: scrubNullableNumberField(output.slotNumber, "slotNumber", tracker),
    shortName: scrubNullableStringField(output.shortName, "shortName", tracker),
    poolKey: scrubNullableStringField(output.poolKey, "poolKey", tracker),
    fiveHour: output.fiveHour !== null ? scrubWindow(output.fiveHour, "fiveHour", tracker) : null,
    sevenDay: output.sevenDay !== null ? scrubWindow(output.sevenDay, "sevenDay", tracker) : null,
    hasHighUsage: scrubBooleanField(output.hasHighUsage, false, "hasHighUsage", tracker),
    dataUpdatedAt: scrubNullableStringField(output.dataUpdatedAt, "dataUpdatedAt", tracker),
    stale: scrubBooleanField(output.stale, false, "stale", tracker),
    fetchedAt: scrubRequiredStringField(
      output.fetchedAt,
      "1970-01-01T00:00:00Z",
      "fetchedAt",
      tracker,
    ),
    ...(output.source !== undefined
      ? { source: scrubNullableAgentQuotaSource(output.source, "source", tracker) }
      : {}),
    ...(output.staleAt !== undefined
      ? { staleAt: scrubNullableStringField(output.staleAt, "staleAt", tracker) }
      : {}),
  };
  return {
    output: scrubbedOutput,
    scrubbed: tracker.hitCount > 0,
    hitCount: tracker.hitCount,
    scrubbedPaths: tracker.scrubbedPaths,
  };
}
