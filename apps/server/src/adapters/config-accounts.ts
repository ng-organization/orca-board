import { dirname, join } from "node:path";
import {
  AccountSwapAdapterSchema,
  LOCAL_MACHINE_CODE,
  bindingMatchesTargetMachine,
  isLocalMachineBindingKey,
  resolveAccountBindingForMachine,
  resolveQuotaProviderForBindingAdapter,
  type AccountBindingEntry,
  type QuotaProvider,
} from "@orca-board/contract";
import {
  CONFIG_FILE_NAME,
  ORCHESTRATION_OVERRIDE_FILE_NAME,
  findTomlPathLine,
} from "@orca-board/host-runtime";
import { parse as parseToml, TomlError } from "smol-toml";
import { z } from "zod";

type AccountsConfigMap = Readonly<
  Record<
    string,
    {
      readonly claude_code?: Readonly<Record<string, string>> | undefined;
      readonly agy?: Readonly<Record<string, string>> | undefined;
      readonly codex?: Readonly<Record<string, string>> | undefined;
    }
  >
>;

interface AccountResolutionOptions {
  readonly accountBindings?: readonly AccountBindingEntry[] | undefined;
  readonly localCoreId?: string | null | undefined;
}

interface ServerAccountsCarrier {
  readonly accounts: AccountsConfigMap;
  readonly ownerTokenOverride: string | null;
}

interface AccountConsistencyIssue {
  readonly source: string;
  readonly line: number | null;
  readonly column: number | null;
  readonly path: string;
  readonly message: string;
  readonly hint: string;
}

const POSITIVE_ACCOUNT_NUMBER_RE = /^[1-9]\d*$/u;
const PROVIDERS = ["claude_code", "agy", "codex"] as const;

const RawBindingRowSchema = z.object({
  machine_id: z.string(),
  account_alias: z.string(),
  adapter: AccountSwapAdapterSchema,
  account_ref: z.string(),
});

function readOwnRecordProperty(record: unknown, key: string): unknown {
  if (typeof record !== "object" || record === null || !Object.hasOwn(record, key)) {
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
    (typeof input.ownerTokenOverride === "string" || input.ownerTokenOverride === null)
  );
}

function extractAccountsMap(
  accountsOrConfig: AccountsConfigMap | ServerAccountsCarrier,
): AccountsConfigMap {
  return isServerAccountsCarrier(accountsOrConfig)
    ? accountsOrConfig.accounts
    : accountsOrConfig;
}

function lookupProviderAccountTableForMachine(
  accounts: AccountsConfigMap,
  machineId: string,
  provider: QuotaProvider,
  localCoreId?: string | null,
): unknown {
  const direct = readOwnRecordProperty(readOwnRecordProperty(accounts, machineId), provider);
  if (direct !== undefined) return direct;
  if (!isLocalMachineBindingKey(machineId, localCoreId)) return undefined;
  const fallbackMachine = machineId === LOCAL_MACHINE_CODE ? localCoreId : LOCAL_MACHINE_CODE;
  if (fallbackMachine === undefined || fallbackMachine === null || fallbackMachine.length === 0) {
    return undefined;
  }
  return readOwnRecordProperty(readOwnRecordProperty(accounts, fallbackMachine), provider);
}

/**
 * Forward lookup: resolves an account short name to its positive integer account
 * number string on `(machineId, provider)`. Prefers authoritative `[[account_bindings]]`
 * when provided, then falls back to transitional `[accounts.<machineId>.<provider>]`.
 * Guards every lookup level with `Object.hasOwn` to reject prototype keys.
 */
export function resolveAccountNumberByShortName(
  accountsOrConfig: AccountsConfigMap | ServerAccountsCarrier,
  machineId: string,
  provider: QuotaProvider,
  shortName: string,
  options?: AccountResolutionOptions,
): string | null {
  if (options?.accountBindings !== undefined) {
    const binding = resolveAccountBindingForMachine(
      options.accountBindings,
      machineId,
      options.localCoreId,
      shortName,
    );
    if (
      binding !== null &&
      resolveQuotaProviderForBindingAdapter(binding.adapter) === provider &&
      binding.accountRef !== undefined &&
      POSITIVE_ACCOUNT_NUMBER_RE.test(binding.accountRef)
    ) {
      return binding.accountRef;
    }
  }
  const providerTable = lookupProviderAccountTableForMachine(
    extractAccountsMap(accountsOrConfig),
    machineId,
    provider,
    options?.localCoreId,
  );
  const value = readOwnRecordProperty(providerTable, shortName);
  return typeof value === "string" ? value : null;
}

/**
 * Reverse lookup: resolves a local positive integer account number string to
 * its configured short name on `(machineId, provider)`. Prefers authoritative
 * `[[account_bindings]]` when provided, then falls back to transitional `[accounts.*]`.
 */
export function resolveAccountShortNameByNumber(
  accountsOrConfig: AccountsConfigMap | ServerAccountsCarrier,
  machineId: string,
  provider: QuotaProvider,
  accountNumber: string,
  options?: AccountResolutionOptions,
): string | null {
  if (typeof accountNumber !== "string") return null;
  if (options?.accountBindings !== undefined) {
    for (const binding of options.accountBindings) {
      if (
        resolveQuotaProviderForBindingAdapter(binding.adapter) === provider &&
        binding.accountRef === accountNumber &&
        bindingMatchesTargetMachine(binding.machineId, machineId, options.localCoreId)
      ) {
        return binding.accountAlias;
      }
    }
  }
  const providerTable = lookupProviderAccountTableForMachine(
    extractAccountsMap(accountsOrConfig),
    machineId,
    provider,
    options?.localCoreId,
  );
  if (typeof providerTable !== "object" || providerTable === null) return null;
  for (const [shortName, mappedNumber] of Object.entries(providerTable)) {
    if (typeof mappedNumber === "string" && mappedNumber === accountNumber) {
      return shortName;
    }
  }
  return null;
}

interface NumericBindingEntry {
  readonly machineId: string;
  readonly accountAlias: string;
  readonly provider: QuotaProvider;
  readonly accountRef: string;
}

function extractNumericAccountBindings(orchText: string): readonly NumericBindingEntry[] {
  let doc: Record<string, unknown>;
  try {
    doc = parseToml(orchText);
  } catch (err: unknown) {
    if (err instanceof TomlError) return [];
    throw err;
  }
  const rawBindings = doc["account_bindings"];
  if (!Array.isArray(rawBindings)) return [];
  const entries: NumericBindingEntry[] = [];
  for (const item of rawBindings) {
    const parsed = RawBindingRowSchema.safeParse(item);
    if (!parsed.success) continue;
    const provider = resolveQuotaProviderForBindingAdapter(parsed.data.adapter);
    if (provider === null || !POSITIVE_ACCOUNT_NUMBER_RE.test(parsed.data.account_ref)) continue;
    entries.push({
      machineId: parsed.data.machine_id,
      accountAlias: parsed.data.account_alias,
      provider,
      accountRef: parsed.data.account_ref,
    });
  }
  return entries;
}

function checkBindingAgainstMachineAccounts(params: {
  readonly binding: NumericBindingEntry;
  readonly machineAccounts: NonNullable<AccountsConfigMap[string]>;
  readonly sourceLabel: string;
  readonly sourceText: string;
}): readonly AccountConsistencyIssue[] {
  const { binding, machineAccounts, sourceLabel, sourceText } = params;
  const issues: AccountConsistencyIssue[] = [];
  for (const provider of PROVIDERS) {
    const providerTable = machineAccounts[provider];
    if (providerTable === undefined || !Object.hasOwn(providerTable, binding.accountAlias)) continue;
    const mappedNumber = providerTable[binding.accountAlias];
    if (mappedNumber === undefined) continue;
    const line = findTomlPathLine(sourceText, ["accounts", binding.machineId, provider, binding.accountAlias]);
    const path = `accounts.${binding.machineId}.${provider}.${binding.accountAlias}`;
    if (provider !== binding.provider) {
      issues.push({
        source: sourceLabel,
        line,
        column: null,
        path,
        message: `Account short name "${binding.accountAlias}" on machine "${binding.machineId}" is mapped under "${provider}" in ${CONFIG_FILE_NAME} but bound to "${binding.provider}" in ${ORCHESTRATION_OVERRIDE_FILE_NAME}`,
        hint: `Align [accounts.${binding.machineId}.${binding.provider}] with [[account_bindings]] or remove the transitional [accounts.*] entry.`,
      });
    } else if (mappedNumber !== binding.accountRef) {
      issues.push({
        source: sourceLabel,
        line,
        column: null,
        path,
        message: `Account short name "${binding.accountAlias}" on machine "${binding.machineId}" has a conflicting account number between ${CONFIG_FILE_NAME} and ${ORCHESTRATION_OVERRIDE_FILE_NAME}`,
        hint: `Ensure [accounts.${binding.machineId}.${provider}] matches [[account_bindings]].account_ref or migrate exclusively to [[account_bindings]].`,
      });
    }
  }
  return issues;
}

/**
 * Validates transitional consistency between `[accounts.<machineId>.<provider>]`
 * in `config.toml` and `[[account_bindings]]` in sibling `orchestration.toml`.
 */
export function collectAccountBindingsConsistencyIssues(params: {
  readonly accounts: AccountsConfigMap | undefined;
  readonly configFile: string;
  readonly sourceLabel: string;
  readonly sourceText: string;
  readonly readText: (filePath: string) => string | null;
}): readonly AccountConsistencyIssue[] {
  if (params.accounts === undefined) return [];
  const orchPath = join(dirname(params.configFile), ORCHESTRATION_OVERRIDE_FILE_NAME);
  const orchText = params.readText(orchPath);
  if (orchText === null || orchText.trim().length === 0) return [];
  const issues: AccountConsistencyIssue[] = [];
  for (const binding of extractNumericAccountBindings(orchText)) {
    const machineAccounts = params.accounts[binding.machineId];
    if (machineAccounts === undefined) continue;
    issues.push(
      ...checkBindingAgainstMachineAccounts({
        binding,
        machineAccounts,
        sourceLabel: params.sourceLabel,
        sourceText: params.sourceText,
      }),
    );
  }
  return issues;
}
