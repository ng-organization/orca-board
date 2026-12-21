import {
  AgentsSectionSchema,
  BoardSectionSchema,
  HerdrSectionSchema,
  LoggingSectionSchema,
  MAX_MACHINE_NAME_LENGTH,
  ModelAssignmentSchema,
  ProjectsSectionSchema,
  QuotaToolsSectionSchema,
  REMOVED_CONFIG_SECTION_SCHEMAS,
  ServerSectionSchema,
  TailscaleSectionSchema,
  containsEmailLikeText,
  formatSafeConfigPath,
  refineSharedHerdrSection,
  sanitizeConfigKeySegment,
  type KnownCommandRule,
  type QuotaProvider,
  type QuotaToolsSection,
} from "@orca-board/contract";
import {
  ORCA_DEFAULT_LOCALE_ENV,
  ORCA_MACHINE_NAME_ENV,
  ORCA_PORT_ENV,
  findTomlPathLine,
  mergeConfigRecords as mergeRawConfigObjects,
} from "@orca-board/host-runtime";
import { z } from "zod";

export {
  findTomlPathLine,
  mergeRawConfigObjects,
  type KnownCommandRule,
  type QuotaToolsSection,
};

const QUOTA_CACHE_TTL_MIN_SECONDS = 30;
const QUOTA_CACHE_TTL_MAX_SECONDS = 3600;
const QUOTA_MIN_REFRESH_INTERVAL_MIN_SECONDS = 5;
const QUOTA_MIN_REFRESH_INTERVAL_MAX_SECONDS = 300;
const QUOTA_TIMEOUT_MIN_SECONDS = 3;
const QUOTA_TIMEOUT_MAX_SECONDS = 60;
const QUOTA_SESSION_STALE_MIN_SECONDS = 60;
const QUOTA_SESSION_STALE_MAX_SECONDS = 86_400;
const MAX_ACCOUNT_SHORT_NAME_LENGTH = 80;

export const QUOTA_CONFIG_DEFAULTS = {
  cache_ttl_seconds: 180,
  min_refresh_interval_seconds: 30,
  timeout_seconds: 30,
  session_self_reported_stale_seconds: 900,
} as const;

const QUOTA_RANGE_HINTS: Readonly<Record<string, string>> = {
  "quota.cache_ttl_seconds": `Set quota.cache_ttl_seconds to an integer between ${String(QUOTA_CACHE_TTL_MIN_SECONDS)} and ${String(QUOTA_CACHE_TTL_MAX_SECONDS)} (default: ${String(QUOTA_CONFIG_DEFAULTS.cache_ttl_seconds)}).`,
  "quota.min_refresh_interval_seconds": `Set quota.min_refresh_interval_seconds to an integer between ${String(QUOTA_MIN_REFRESH_INTERVAL_MIN_SECONDS)} and ${String(QUOTA_MIN_REFRESH_INTERVAL_MAX_SECONDS)} (default: ${String(QUOTA_CONFIG_DEFAULTS.min_refresh_interval_seconds)}).`,
  "quota.timeout_seconds": `Set quota.timeout_seconds to an integer between ${String(QUOTA_TIMEOUT_MIN_SECONDS)} and ${String(QUOTA_TIMEOUT_MAX_SECONDS)} (default: ${String(QUOTA_CONFIG_DEFAULTS.timeout_seconds)}).`,
  "quota.session_self_reported_stale_seconds": `Set quota.session_self_reported_stale_seconds to an integer between ${String(QUOTA_SESSION_STALE_MIN_SECONDS)} and ${String(QUOTA_SESSION_STALE_MAX_SECONDS)} (default: ${String(QUOTA_CONFIG_DEFAULTS.session_self_reported_stale_seconds)}).`,
};

const QuotaCacheTtlSecondsSchema = z.number().int().min(QUOTA_CACHE_TTL_MIN_SECONDS).max(QUOTA_CACHE_TTL_MAX_SECONDS);
const QuotaMinRefreshIntervalSecondsSchema = z.number().int().min(QUOTA_MIN_REFRESH_INTERVAL_MIN_SECONDS).max(QUOTA_MIN_REFRESH_INTERVAL_MAX_SECONDS);
const QuotaTimeoutSecondsSchema = z.number().int().min(QUOTA_TIMEOUT_MIN_SECONDS).max(QUOTA_TIMEOUT_MAX_SECONDS);
const QuotaSessionStaleSecondsSchema = z.number().int().min(QUOTA_SESSION_STALE_MIN_SECONDS).max(QUOTA_SESSION_STALE_MAX_SECONDS);

const QuotaSectionSchema = z.strictObject({
  cache_ttl_seconds: QuotaCacheTtlSecondsSchema.default(QUOTA_CONFIG_DEFAULTS.cache_ttl_seconds),
  min_refresh_interval_seconds: QuotaMinRefreshIntervalSecondsSchema.default(QUOTA_CONFIG_DEFAULTS.min_refresh_interval_seconds),
  timeout_seconds: QuotaTimeoutSecondsSchema.default(QUOTA_CONFIG_DEFAULTS.timeout_seconds),
  session_self_reported_stale_seconds: QuotaSessionStaleSecondsSchema.default(QUOTA_CONFIG_DEFAULTS.session_self_reported_stale_seconds),
});
export type QuotaSectionConfig = z.infer<typeof QuotaSectionSchema>;

const PartialQuotaSectionSchema = z.strictObject({
  cache_ttl_seconds: QuotaCacheTtlSecondsSchema.optional(),
  min_refresh_interval_seconds: QuotaMinRefreshIntervalSecondsSchema.optional(),
  timeout_seconds: QuotaTimeoutSecondsSchema.optional(),
  session_self_reported_stale_seconds: QuotaSessionStaleSecondsSchema.optional(),
});

const ProviderCommandConfigSchema = z.strictObject({
  enabled: z.boolean().optional(),
  launch_command: z.array(z.string().min(1).max(200)).min(1).max(24).optional(),
  quota_command: z.array(z.string().min(1).max(200)).min(1).max(24).optional(),
});

const ProvidersSectionSchema = z.strictObject({
  claude_code: ProviderCommandConfigSchema.optional(),
  agy: ProviderCommandConfigSchema.optional(),
  codex: ProviderCommandConfigSchema.optional(),
});

const AccountShortNameKeySchema = z
  .string()
  .min(1)
  .max(MAX_ACCOUNT_SHORT_NAME_LENGTH)
  .refine(
    (name) =>
      name.length > MAX_ACCOUNT_SHORT_NAME_LENGTH ||
      (name.trim() === name && !containsEmailLikeText(name)),
    "Account short name must be a non-empty trimmed string without email addresses",
  );

const AccountNumberStringSchema = z
  .string()
  .min(1)
  .max(32)
  .regex(
    /^[1-9]\d*$/u,
    'Account number must be a positive integer string such as "1"',
  );

const ProviderAccountShortNamesSchema = z
  .record(AccountShortNameKeySchema, AccountNumberStringSchema)
  .superRefine((table, ctx) => {
    const firstShortNameByNumber = new Map<string, string>();
    for (const [shortName, accountNumber] of Object.entries(table)) {
      const existing = firstShortNameByNumber.get(accountNumber);
      if (existing !== undefined) {
        const safeExisting = containsEmailLikeText(existing)
          ? "<redacted-key>"
          : existing;
        ctx.addIssue({
          code: "custom",
          path: [shortName],
          message: `Duplicate account number "${accountNumber}" (already mapped by short name "${safeExisting}")`,
        });
      } else {
        firstShortNameByNumber.set(accountNumber, shortName);
      }
    }
  });

const MachineAccountsConfigSchema = z.strictObject({
  claude_code: ProviderAccountShortNamesSchema.optional(),
  agy: ProviderAccountShortNamesSchema.optional(),
  codex: ProviderAccountShortNamesSchema.optional(),
});

const AccountsMachineIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u,
    "Machine identifier must start with an alphanumeric character and contain only letters, digits, '.', '_', ':', or '-'",
  );

const AccountsSectionSchema = z.record(
  AccountsMachineIdSchema,
  MachineAccountsConfigSchema,
);
export type AccountsConfigMap = z.infer<typeof AccountsSectionSchema>;

const ServerAgentsSectionSchema = AgentsSectionSchema.required({
  slash_commands_probe_timeout_seconds: true,
});

export const RawConfigSchema = z
  .strictObject({
    server: ServerSectionSchema,
    herdr: HerdrSectionSchema,
    tailscale: TailscaleSectionSchema,
    logging: LoggingSectionSchema,
    board: BoardSectionSchema.optional(),
    projects: ProjectsSectionSchema.optional(),
    models: z.array(ModelAssignmentSchema).optional(),
    providers: ProvidersSectionSchema.optional(),
    quota: QuotaSectionSchema.default(QUOTA_CONFIG_DEFAULTS),
    quota_tools: QuotaToolsSectionSchema.optional(),
    accounts: AccountsSectionSchema.optional(),
    agents: ServerAgentsSectionSchema,
    ...REMOVED_CONFIG_SECTION_SCHEMAS,
  })
  .superRefine(refineSharedHerdrSection);

export type RawConfig = z.infer<typeof RawConfigSchema>;

export const PartialOverrideConfigSchema = z.strictObject({
  server: ServerSectionSchema.partial().optional(),
  herdr: HerdrSectionSchema.partial().optional(),
  tailscale: TailscaleSectionSchema.partial().optional(),
  logging: LoggingSectionSchema.partial().optional(),
  board: BoardSectionSchema.optional(),
  projects: ProjectsSectionSchema.optional(),
  models: z.array(ModelAssignmentSchema).optional(),
  providers: ProvidersSectionSchema.partial().optional(),
  quota: PartialQuotaSectionSchema.optional(),
  quota_tools: QuotaToolsSectionSchema.optional(),
  accounts: AccountsSectionSchema.optional(),
  agents: AgentsSectionSchema.partial().optional(),
  ...REMOVED_CONFIG_SECTION_SCHEMAS,
});

export function formatSafeConfigIssuePath(
  path: readonly PropertyKey[],
): string {
  return formatSafeConfigPath(path);
}

export function hintForConfigZodIssue(
  issue: z.core.$ZodIssue,
  pathText: string,
): string {
  if (pathText === "server.host") {
    return 'Set server.host = "127.0.0.1" (binding to non-loopback interfaces is prohibited).';
  }
  if (pathText === "server.port") {
    return `Set server.port to an integer between 0 and 65535 (or use ${ORCA_PORT_ENV}).`;
  }
  if (pathText === "board.default_locale") {
    return `Set board.default_locale to "zh-CN" or "en", or omit it to fall back to browser language (override via ${ORCA_DEFAULT_LOCALE_ENV}).`;
  }
  if (pathText === "board.machine_name") {
    return `Set board.machine_name to a non-empty name (1–${String(MAX_MACHINE_NAME_LENGTH)} characters) without internal codes like "m1" (override via ${ORCA_MACHINE_NAME_ENV}).`;
  }
  const quotaHint = QUOTA_RANGE_HINTS[pathText];
  if (quotaHint !== undefined) {
    return quotaHint;
  }
  if (pathText.startsWith("accounts.")) {
    return 'Map each non-email short name under [accounts.<machineId>.<provider>] to a unique positive integer string such as "1".';
  }
  if (issue.code === "unrecognized_keys") {
    if (
      pathText.startsWith("providers.") &&
      issue.keys.includes("account_names")
    ) {
      return "Move account short names out of [providers.*] into [accounts.<machineId>.<provider>] (for example [accounts.m1.agy]).";
    }
    const safeKeys = issue.keys.map((key) => sanitizeConfigKeySegment(key));
    return `Remove unknown keys (${safeKeys.join(", ")}) or check spelling against defaults.toml.`;
  }
  return "Check the expected type and allowed range in defaults.toml.";
}

interface ServerAccountsCarrier {
  readonly accounts: AccountsConfigMap;
  readonly ownerTokenOverride: string | null;
}

function readOwnRecordProperty(record: unknown, key: string): unknown {
  if (
    typeof record !== "object" ||
    record === null ||
    !Object.hasOwn(record, key)
  ) {
    return undefined;
  }
  return Object.getOwnPropertyDescriptor(record, key)?.value;
}

function isServerAccountsCarrier(
  input: AccountsConfigMap | ServerAccountsCarrier,
): input is ServerAccountsCarrier {
  return (
    Object.hasOwn(input, "ownerTokenOverride") &&
    "ownerTokenOverride" in input &&
    (typeof input.ownerTokenOverride === "string" ||
      input.ownerTokenOverride === null)
  );
}

function extractAccountsMap(
  accountsOrConfig: AccountsConfigMap | ServerAccountsCarrier,
): AccountsConfigMap {
  return isServerAccountsCarrier(accountsOrConfig)
    ? accountsOrConfig.accounts
    : accountsOrConfig;
}

function lookupProviderAccountTable(
  accountsOrConfig: AccountsConfigMap | ServerAccountsCarrier,
  machineId: string,
  provider: QuotaProvider,
): unknown {
  const accounts = extractAccountsMap(accountsOrConfig);
  const machineEntry = readOwnRecordProperty(accounts, machineId);
  return readOwnRecordProperty(machineEntry, provider);
}

/**
 * Forward lookup: resolves an owner-configured account short name to its
 * positive integer account number string on `(machineId, provider)`.
 * Guards every lookup level with `Object.hasOwn` to reject prototype keys.
 */
export function resolveAccountNumberByShortName(
  accountsOrConfig: AccountsConfigMap | ServerAccountsCarrier,
  machineId: string,
  provider: QuotaProvider,
  shortName: string,
): string | null {
  const providerTable = lookupProviderAccountTable(
    accountsOrConfig,
    machineId,
    provider,
  );
  const value = readOwnRecordProperty(providerTable, shortName);
  return typeof value === "string" ? value : null;
}

/**
 * Reverse lookup: resolves a local positive integer account number string to
 * its owner-configured short name on `(machineId, provider)`.
 */
export function resolveAccountShortNameByNumber(
  accountsOrConfig: AccountsConfigMap | ServerAccountsCarrier,
  machineId: string,
  provider: QuotaProvider,
  accountNumber: string,
): string | null {
  if (typeof accountNumber !== "string") {
    return null;
  }
  const providerTable = lookupProviderAccountTable(
    accountsOrConfig,
    machineId,
    provider,
  );
  if (typeof providerTable !== "object" || providerTable === null) {
    return null;
  }
  for (const [shortName, mappedNumber] of Object.entries(providerTable)) {
    if (typeof mappedNumber === "string" && mappedNumber === accountNumber) {
      return shortName;
    }
  }
  return null;
}
