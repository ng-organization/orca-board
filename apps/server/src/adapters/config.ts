import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  BoardLocaleSchema,
  replaceEmailLikeSubstrings,
  type BoardLocale,
  type RemoteAliases,
} from "@orca-board/contract";
import {
  DEFAULTS_TOML_PATH,
  ORCA_DEFAULT_LOCALE_ENV,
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
  type RawConfig,
} from "./config-schema.ts";
import {
  hintForRemoteAliasesPath,
  mergeFileConfigWithAliases,
} from "./config-remote-aliases.ts";
import { resolveServerPaths, type ResolvedServerPaths } from "./paths.ts";

export {
  resolveAccountNumberByShortName,
  resolveAccountShortNameByNumber,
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
  readonly logging: RawConfig["logging"];
  readonly board: {
    readonly defaultLocale: BoardLocale | null;
  };
  readonly projects?: {
    readonly remoteAliases: RemoteAliases;
  };
  readonly models: NonNullable<RawConfig["models"]>;
  readonly providers: NonNullable<RawConfig["providers"]>;
  readonly quota: QuotaSectionConfig;
  readonly accounts: AccountsConfigMap;
  readonly agents: {
    readonly known_commands: NonNullable<
      NonNullable<RawConfig["agents"]>["known_commands"]
    >;
    readonly slash_commands_probe_timeout_seconds: number;
  };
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
          message: replaceEmailLikeSubstrings(err.message, "<redacted-key>"),
          hint: "Fix the TOML syntax error on the indicated line (check quotes, brackets, and key = value format).",
        },
      ]);
    }
    throw err;
  }
}

function formatZodIssues(
  sourceLabel: string,
  tomlText: string,
  issues: readonly z.core.$ZodIssue[],
): ConfigIssueDetail[] {
  return issues.map((issue) => {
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
      message: replaceEmailLikeSubstrings(issue.message, "<redacted-key>"),
      hint: hintForRemoteAliasesPath(safePath) ?? hintForConfigZodIssue(issue, safePath),
    };
  });
}

function readOptionalEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | null {
  const trimmed = env[key]?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : null;
}

function resolveEnvDefaultLocale(
  env: Readonly<Record<string, string | undefined>>,
): BoardLocale | null {
  const raw = readOptionalEnv(env, ORCA_DEFAULT_LOCALE_ENV);
  if (raw === null) {
    return null;
  }
  const parsed = BoardLocaleSchema.safeParse(raw);
  if (!parsed.success) {
    const safeRaw = replaceEmailLikeSubstrings(raw, "<redacted-key>");
    throw new ConfigValidationError([
      {
        source: `env:${ORCA_DEFAULT_LOCALE_ENV}`,
        line: null,
        column: null,
        path: "board.default_locale",
        message: `Expected "zh-CN" or "en", got "${safeRaw}"`,
        hint: `Set ${ORCA_DEFAULT_LOCALE_ENV} to "zh-CN" or "en", or unset it to use [board].default_locale / browser language.`,
      },
    ]);
  }
  return parsed.data;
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
  const envDefaultLocale = resolveEnvDefaultLocale(env);
  const envLayer: Record<string, unknown> = {
    server: { port: portRes.port },
  };
  if (envHcBin !== null) {
    envLayer["herdr"] = { bin: envHcBin };
  }
  if (envTailscaleBin !== null) {
    envLayer["tailscale"] = { bin: envTailscaleBin };
  }
  if (envDefaultLocale !== null) {
    envLayer["board"] = { default_locale: envDefaultLocale };
  }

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

function loadOverrideConfig(
  configFile: string,
  overrideText: string | null,
): { readonly overrideObj: Record<string, unknown>; readonly filePort: number | null } {
  if (overrideText === null || overrideText.trim().length === 0) {
    return { overrideObj: {}, filePort: null };
  }
  const overrideObj = parseTomlDocument(configFile, overrideText);
  const partialResult = PartialOverrideConfigSchema.safeParse(overrideObj);
  if (!partialResult.success) {
    throw new ConfigValidationError(
      formatZodIssues(configFile, overrideText, partialResult.error.issues),
    );
  }
  return { overrideObj, filePort: partialResult.data.server?.port ?? null };
}

export function loadServerConfig(options?: LoadConfigOptions): ServerConfig {
  const env = options?.env ?? process.env;
  const readText = options?.readFileText ?? defaultReadFileOrNull;
  const paths = resolveServerPaths({ env, ...(options?.homeDir !== undefined ? { homeDir: options.homeDir } : {}) });
  const defaultsText = readFileSync(DEFAULTS_TOML_PATH, "utf8");
  const defaultsObj = parseTomlDocument("defaults.toml", defaultsText);
  const overrideText = readText(paths.configFile);
  const { overrideObj, filePort } = loadOverrideConfig(paths.configFile, overrideText);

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
  const { nextConfig, ownerTokenOverride } = applyEnvironmentOverrides(
    mergedFile.mergedWithFile,
    filePort,
    paths,
    env,
  );
  const validated = RawConfigSchema.safeParse(nextConfig);
  const sourceLabel = overrideText !== null ? paths.configFile : "defaults.toml";
  const sourceText = overrideText ?? defaultsText;
  if (!validated.success) {
    throw new ConfigValidationError(formatZodIssues(sourceLabel, sourceText, validated.error.issues));
  }
  validateModelRoles(validated.data.models, paths.configFile, sourceLabel, sourceText, readText);

  return {
    paths,
    server: validated.data.server,
    herdr: validated.data.herdr,
    tailscale: validated.data.tailscale,
    logging: validated.data.logging,
    board: {
      defaultLocale: validated.data.board?.default_locale ?? null,
    },
    projects: { remoteAliases: mergedFile.remoteAliases },
    models: validated.data.models ?? [],
    providers: validated.data.providers ?? {},
    quota: validated.data.quota,
    accounts: validated.data.accounts ?? {},
    agents: {
      known_commands: validated.data.agents.known_commands ?? [],
      slash_commands_probe_timeout_seconds:
        validated.data.agents.slash_commands_probe_timeout_seconds,
    },
    ownerTokenOverride,
  };
}
