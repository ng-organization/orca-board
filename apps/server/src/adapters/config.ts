import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  sanitizeConfigErrorText,
  type BoardLocale,
  type RemoteAliases,
} from "@orca-board/contract";
import {
  DEFAULTS_TOML_PATH,
  ORCA_HC_BIN_ENV,
  ORCA_PORT_ENV,
  ORCA_TAILSCALE_BIN_ENV,
  ORCHESTRATION_OVERRIDE_FILE_NAME,
  resolveEffectiveOrchestrationRoleIds,
  resolveRuntimePort,
} from "@orca-board/host-runtime";
import { parse as parseToml, TomlError } from "smol-toml";
import type { z } from "zod";
import {
  readOptionalEnv,
  resolveEnvDefaultLocale,
  resolveEnvMachineName,
  resolveLocalMachineDisplayName,
  type EnvConfigIssue,
} from "./config-env.ts";
import {
  PartialOverrideConfigSchema,
  RawConfigSchema,
  findTomlPathLine,
  formatSafeConfigIssuePath,
  hintForConfigZodIssue,
  mergeRawConfigObjects,
  resolveAccountNumberByShortName,
  resolveAccountShortNameByNumber,
  type AccountsConfigMap,
  type QuotaSectionConfig,
  type QuotaToolsSection,
  type RawConfig,
} from "./config-schema.ts";
import {
  collectAccountBindingsConsistencyIssues,
} from "./config-accounts.ts";
import {
  hintForRemoteAliasesPath,
  mergeFileConfigWithAliases,
} from "./config-remote-aliases.ts";
import { resolveServerPaths, type ResolvedServerPaths } from "./paths.ts";

export {
  resolveAccountNumberByShortName,
  resolveAccountShortNameByNumber,
  resolveLocalMachineDisplayName,
  type AccountsConfigMap,
  type QuotaSectionConfig,
};

export interface ConfigIssueDetail {
  readonly source: string;
  readonly line: number | null;
  readonly column: number | null;
  readonly path: string;
  readonly message: string;
  readonly hint: string;
}

export class ConfigValidationError extends Error {
  readonly issues: readonly ConfigIssueDetail[];

  constructor(issues: readonly ConfigIssueDetail[]) {
    const summary = issues
      .map((issue) => {
        const loc =
          issue.line !== null
            ? `${issue.source}:${String(issue.line)}${issue.column !== null ? `:${String(issue.column)}` : ""}`
            : issue.source;
        const field = issue.path.length > 0 ? ` (${issue.path})` : "";
        return `${loc}${field}: ${issue.message}. Hint: ${issue.hint}`;
      })
      .join("\n");
    super(`Invalid configuration:\n${summary}`);
    this.name = "ConfigValidationError";
    this.issues = issues;
  }
}

export interface ServerConfig {
  readonly paths: ResolvedServerPaths;
  readonly server: RawConfig["server"];
  readonly herdr: RawConfig["herdr"];
  readonly tailscale: RawConfig["tailscale"];
  readonly workOverview: RawConfig["work_overview"];
  readonly logging: RawConfig["logging"];
  readonly board: {
    readonly defaultLocale: BoardLocale | null;
    readonly machineName: string | null;
    readonly localMachineLabel: string;
  };
  readonly projects: {
    readonly remoteAliases: RemoteAliases;
  };
  readonly models: NonNullable<RawConfig["models"]>;
  readonly providers: NonNullable<RawConfig["providers"]>;
  readonly quota: QuotaSectionConfig;
  readonly quotaTools: QuotaToolsSection;
  readonly accounts: AccountsConfigMap;
  readonly agents: {
    readonly known_commands: NonNullable<NonNullable<RawConfig["agents"]>["known_commands"]>;
    readonly slash_commands_probe_timeout_seconds: number;
  };
  readonly artifacts: RawConfig["artifacts"];
  readonly ownerTokenOverride: string | null;
}

export interface LoadConfigOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly readFileText?: (filePath: string) => string | null;
}

function defaultReadFileOrNull(filePath: string): string | null {
  try {
    return readFileSync(filePath, "utf8");
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function parseTomlDocument(
  sourceLabel: string,
  tomlText: string,
): Record<string, unknown> {
  try {
    return parseToml(tomlText);
  } catch (err: unknown) {
    if (err instanceof TomlError) {
      throw new ConfigValidationError([
        {
          source: sourceLabel,
          line: err.line,
          column: err.column,
          path: "",
          message: sanitizeConfigErrorText(err.message),
          hint: "Fix the TOML syntax error on the indicated line (check quotes, brackets, and key = value format).",
        },
      ]);
    }
    throw err;
  }
}

function formatConfigIssue(
  sourceLabel: string,
  tomlText: string,
  issue: z.core.$ZodIssue,
): ConfigIssueDetail {
  const lookupPath =
    issue.code === "unrecognized_keys" && issue.keys[0] !== undefined
      ? [...issue.path, issue.keys[0]]
      : issue.path;
  const safePath = formatSafeConfigIssuePath(issue.path);
  return {
    source: sourceLabel,
    line: findTomlPathLine(tomlText, lookupPath),
    column: null,
    path: safePath,
    message: sanitizeConfigErrorText(issue.message),
    hint: hintForRemoteAliasesPath(safePath) ?? hintForConfigZodIssue(issue, safePath),
  };
}

function throwEnvIssue(issue: EnvConfigIssue): never {
  throw new ConfigValidationError([issue]);
}

function applyEnvironmentOverrides(
  merged: Record<string, unknown>,
  filePort: number | null,
  paths: ResolvedServerPaths,
  env: Readonly<Record<string, string | undefined>>,
): {
  readonly nextConfig: Record<string, unknown>;
  readonly ownerTokenOverride: string | null;
} {
  const portRes = resolveRuntimePort({
    purpose: "listen",
    env,
    paths,
    filePort,
  });
  if (!portRes.ok) {
    throw new ConfigValidationError([
      {
        source: `env:${ORCA_PORT_ENV}`,
        line: null,
        column: null,
        path: "server.port",
        message: `Expected an integer port between 0 and 65535 without leading zeros, got "${portRes.rawValue}"`,
        hint: `Set ${ORCA_PORT_ENV} to 0 or an integer between 1 and 65535 without leading zeros.`,
      },
    ]);
  }

  const envHcBin = readOptionalEnv(env, ORCA_HC_BIN_ENV);
  const envTailscaleBin = readOptionalEnv(env, ORCA_TAILSCALE_BIN_ENV);
  const envDefaultLocale = resolveEnvDefaultLocale(env, throwEnvIssue);
  const envMachineName = resolveEnvMachineName(env, throwEnvIssue);
  const envLayer: Record<string, unknown> = {
    server: { port: portRes.port },
  };
  if (envHcBin !== null) {
    envLayer["herdr"] = { bin: envHcBin };
  }
  if (envTailscaleBin !== null) {
    envLayer["tailscale"] = { bin: envTailscaleBin };
  }
  const envBoard: Record<string, unknown> = {};
  if (envDefaultLocale !== null) envBoard["default_locale"] = envDefaultLocale;
  if (envMachineName !== null) envBoard["machine_name"] = envMachineName;
  if (Object.keys(envBoard).length > 0) envLayer["board"] = envBoard;

  return {
    nextConfig: mergeRawConfigObjects(merged, envLayer),
    ownerTokenOverride: readOptionalEnv(env, "ORCA_OWNER_TOKEN"),
  };
}

function validateModelRoles(models: readonly { readonly role: string }[] | undefined, configFile: string, sourceLabel: string, sourceText: string, readText: (p: string) => string | null): void {
  if (models === undefined || models.length === 0) return;
  const orchPath = join(dirname(configFile), ORCHESTRATION_OVERRIDE_FILE_NAME);
  const orchText = readText(orchPath);
  const roleIds = resolveEffectiveOrchestrationRoleIds(orchText !== null ? { localOverrideToml: orchText, localOverridePath: orchPath } : undefined);
  const issues = models.flatMap((m, i) => roleIds.has(m.role) ? [] : [{
    source: sourceLabel, line: findTomlPathLine(sourceText, ["models", i, "role"]), column: null, path: `models.${String(i)}.role`,
    message: `Unknown role "${m.role}" (not defined in orchestration role table)`,
    hint: `Use a role id from orchestration-tables.toml or define [roles.${m.role}] in ${ORCHESTRATION_OVERRIDE_FILE_NAME}.`,
  }]);
  if (issues.length > 0) throw new ConfigValidationError(issues);
}

export function loadServerConfig(options?: LoadConfigOptions): ServerConfig {
  const env = options?.env ?? process.env;
  const readText = options?.readFileText ?? defaultReadFileOrNull;
  const paths = resolveServerPaths({ env, ...(options?.homeDir !== undefined ? { homeDir: options.homeDir } : {}) });
  const defaultsText = readFileSync(DEFAULTS_TOML_PATH, "utf8");
  const defaultsObj = parseTomlDocument("defaults.toml", defaultsText);
  const overrideText = readText(paths.configFile);
  let overrideObj: Record<string, unknown> = {};
  let filePort: number | null = null;

  if (overrideText !== null && overrideText.trim().length > 0) {
    overrideObj = parseTomlDocument(paths.configFile, overrideText);
    const partialResult = PartialOverrideConfigSchema.safeParse(overrideObj);
    if (!partialResult.success) {
      throw new ConfigValidationError(partialResult.error.issues.map((i) => formatConfigIssue(paths.configFile, overrideText, i)));
    }
    filePort = partialResult.data.server?.port ?? null;
  }

  const mergedFile = mergeFileConfigWithAliases({
    defaultsObj,
    defaultsText,
    overrideObj,
    overrideFile: paths.configFile,
    overrideText,
  });
  if (!mergedFile.ok) {
    throw new ConfigValidationError(mergedFile.issues);
  }
  const { nextConfig, ownerTokenOverride } = applyEnvironmentOverrides(mergedFile.mergedWithFile, filePort, paths, env);
  const validated = RawConfigSchema.safeParse(nextConfig);
  const sourceLabel = overrideText !== null ? paths.configFile : "defaults.toml";
  const sourceText = overrideText ?? defaultsText;
  if (!validated.success) {
    throw new ConfigValidationError(validated.error.issues.map((i) => formatConfigIssue(sourceLabel, sourceText, i)));
  }
  validateModelRoles(validated.data.models, paths.configFile, sourceLabel, sourceText, readText);
  const consistencyIssues = collectAccountBindingsConsistencyIssues({
    accounts: validated.data.accounts, configFile: paths.configFile, sourceLabel, sourceText, readText,
  });
  if (consistencyIssues.length > 0) throw new ConfigValidationError(consistencyIssues);
  const boardMachineName = validated.data.board?.machine_name ?? null;
  return {
    paths, server: validated.data.server, herdr: validated.data.herdr, tailscale: validated.data.tailscale, logging: validated.data.logging,
    workOverview: validated.data.work_overview,
    board: {
      defaultLocale: validated.data.board?.default_locale ?? null,
      machineName: boardMachineName,
      localMachineLabel: resolveLocalMachineDisplayName(boardMachineName),
    },
    projects: { remoteAliases: mergedFile.remoteAliases },
    models: validated.data.models ?? [], providers: validated.data.providers ?? {},
    quota: validated.data.quota, quotaTools: validated.data.quota_tools ?? {}, accounts: validated.data.accounts ?? {},
    agents: {
      known_commands: validated.data.agents.known_commands ?? [],
      slash_commands_probe_timeout_seconds: validated.data.agents.slash_commands_probe_timeout_seconds,
    },
    artifacts: validated.data.artifacts,
    ownerTokenOverride,
  };
}
