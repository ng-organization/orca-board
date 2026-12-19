import {
  AgentsSectionSchema,
  BoardSectionSchema,
  HerdrSectionSchema,
  LoggingSectionSchema,
  ModelAssignmentSchema,
  REMOVED_CONFIG_SECTION_SCHEMAS,
  ServerSectionSchema,
  TailscaleSectionSchema,
  containsEmailLikeText,
  refineSharedHerdrSection,
  type KnownCommandRule,
  type QuotaProvider,
} from "@orca-board/contract";
import {
  findTomlPathLine,
  mergeConfigRecords as mergeRawConfigObjects,
} from "@orca-board/host-runtime";
import { z } from "zod";

export {
  findTomlPathLine,
  mergeRawConfigObjects,
  type KnownCommandRule,
};

const QUOTA_CACHE_TTL_MIN_SECONDS = 30;
const QUOTA_CACHE_TTL_MAX_SECONDS = 3600;
const QUOTA_MIN_REFRESH_INTERVAL_MIN_SECONDS = 5;
const QUOTA_MIN_REFRESH_INTERVAL_MAX_SECONDS = 300;
const QUOTA_TIMEOUT_MIN_SECONDS = 3;
const QUOTA_TIMEOUT_MAX_SECONDS = 60;

const QUOTA_CONFIG_DEFAULTS = {
  cache_ttl_seconds: 180,
  min_refresh_interval_seconds: 30,
  timeout_seconds: 30,
} as const;

export const QUOTA_RANGE_HINTS: Readonly<Record<string, string>> = {
  "quota.cache_ttl_seconds": `Set quota.cache_ttl_seconds to an integer between ${String(QUOTA_CACHE_TTL_MIN_SECONDS)} and ${String(QUOTA_CACHE_TTL_MAX_SECONDS)} (default: ${String(QUOTA_CONFIG_DEFAULTS.cache_ttl_seconds)}).`,
  "quota.min_refresh_interval_seconds": `Set quota.min_refresh_interval_seconds to an integer between ${String(QUOTA_MIN_REFRESH_INTERVAL_MIN_SECONDS)} and ${String(QUOTA_MIN_REFRESH_INTERVAL_MAX_SECONDS)} (default: ${String(QUOTA_CONFIG_DEFAULTS.min_refresh_interval_seconds)}).`,
  "quota.timeout_seconds": `Set quota.timeout_seconds to an integer between ${String(QUOTA_TIMEOUT_MIN_SECONDS)} and ${String(QUOTA_TIMEOUT_MAX_SECONDS)} (default: ${String(QUOTA_CONFIG_DEFAULTS.timeout_seconds)}).`,
};

const QuotaCacheTtlSecondsSchema = z
  .number()
  .int()
  .min(QUOTA_CACHE_TTL_MIN_SECONDS)
  .max(QUOTA_CACHE_TTL_MAX_SECONDS);
const QuotaMinRefreshIntervalSecondsSchema = z
  .number()
  .int()
  .min(QUOTA_MIN_REFRESH_INTERVAL_MIN_SECONDS)
  .max(QUOTA_MIN_REFRESH_INTERVAL_MAX_SECONDS);
const QuotaTimeoutSecondsSchema = z
  .number()
  .int()
  .min(QUOTA_TIMEOUT_MIN_SECONDS)
  .max(QUOTA_TIMEOUT_MAX_SECONDS);

const QuotaSectionSchema = z.strictObject({
  cache_ttl_seconds: QuotaCacheTtlSecondsSchema.default(
    QUOTA_CONFIG_DEFAULTS.cache_ttl_seconds,
  ),
  min_refresh_interval_seconds: QuotaMinRefreshIntervalSecondsSchema.default(
    QUOTA_CONFIG_DEFAULTS.min_refresh_interval_seconds,
  ),
  timeout_seconds: QuotaTimeoutSecondsSchema.default(
    QUOTA_CONFIG_DEFAULTS.timeout_seconds,
  ),
});
export type QuotaSectionConfig = z.infer<typeof QuotaSectionSchema>;

const PartialQuotaSectionSchema = z.strictObject({
  cache_ttl_seconds: QuotaCacheTtlSecondsSchema.optional(),
  min_refresh_interval_seconds: QuotaMinRefreshIntervalSecondsSchema.optional(),
  timeout_seconds: QuotaTimeoutSecondsSchema.optional(),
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
  .max(80)
  .refine(
    (name) => name.trim() === name && !containsEmailLikeText(name),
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
        ctx.addIssue({
          code: "custom",
          path: [shortName],
          message: `Duplicate account number "${accountNumber}" (already mapped by short name "${existing}")`,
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
    models: z.array(ModelAssignmentSchema).optional(),
    providers: ProvidersSectionSchema.optional(),
    quota: QuotaSectionSchema.default(QUOTA_CONFIG_DEFAULTS),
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
  models: z.array(ModelAssignmentSchema).optional(),
  providers: ProvidersSectionSchema.partial().optional(),
  quota: PartialQuotaSectionSchema.optional(),
  accounts: AccountsSectionSchema.optional(),
  agents: AgentsSectionSchema.partial().optional(),
  ...REMOVED_CONFIG_SECTION_SCHEMAS,
});

interface ServerAccountsCarrier {
  readonly accounts: AccountsConfigMap;
  readonly ownerTokenOverride: string | null;
}

function isServerAccountsCarrier(
  input: AccountsConfigMap | ServerAccountsCarrier,
): input is ServerAccountsCarrier {
  return (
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

/**
 * Forward lookup: resolves an owner-configured account short name to its
 * positive integer account number string on `(machineId, provider)`.
 */
export function resolveAccountNumberByShortName(
  accountsOrConfig: AccountsConfigMap | ServerAccountsCarrier,
  machineId: string,
  provider: QuotaProvider,
  shortName: string,
): string | null {
  const accounts = extractAccountsMap(accountsOrConfig);
  return accounts[machineId]?.[provider]?.[shortName] ?? null;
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
  const accounts = extractAccountsMap(accountsOrConfig);
  const table = accounts[machineId]?.[provider];
  if (table === undefined) {
    return null;
  }
  for (const [shortName, mappedNumber] of Object.entries(table)) {
    if (mappedNumber === accountNumber) {
      return shortName;
    }
  }
  return null;
}
