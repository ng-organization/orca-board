import { dirname, join } from "node:path";
import {
  API_PREFIX,
  resolveLayeredProjectsAliases,
  sanitizeConfigErrorText,
  sanitizeConfigKeySegment,
} from "@orca-board/contract";
import {
  DEFAULT_TAILSCALE_BIN, DEFAULTS_TOML_PATH, ORCA_PORT_ENV, ORCA_TAILSCALE_BIN_ENV,
  ORCHESTRATION_OVERRIDE_FILE_NAME, resolveEffectiveOrchestrationRoleIds,
  resolveRuntimePort, type PortPurpose,
} from "@orca-board/host-runtime";
import { defaultReadFileOutcome, type ReadFileOutcome } from "../shared/fs-defaults.ts";
import {
  CLI_DETAIL_I18N_KEYS, buildCliFailure, defaultCliTranslator, type CliFailure, type CliTranslator,
} from "../shared/messages.ts";
import { readFileOutcomeWithGuard } from "../shared/owner-copy-guard.ts";
import {
  CONFIG_FILE_NAME, DEFAULT_API_PREFIX, DEFAULT_PORT, LOOPBACK_HOST, OWNER_CREDENTIAL_FILE_NAME,
  deriveIsolatedPort, readNonEmptyEnv, resolveCliPaths, type CliPaths,
} from "../shared/paths.ts";
import {
  CliMergedTomlSchema, CliOverrideTomlSchema, buildConfigFailure, findTomlFieldLine,
  mergeConfigRecords, parseTomlLayer, validateTomlSchema,
} from "./toml-config.ts";

export {
  CONFIG_FILE_NAME, DEFAULT_API_PREFIX, DEFAULT_PORT, LOOPBACK_HOST, OWNER_CREDENTIAL_FILE_NAME,
  deriveIsolatedPort, readNonEmptyEnv, resolveCliPaths, type CliPaths,
};

export interface ResolvedCliConfig {
  readonly host: typeof LOOPBACK_HOST;
  readonly port: number;
  readonly apiPrefix: string;
  readonly baseUrl: string;
  readonly apiBaseUrl: string;
  readonly tailscaleBin: string;
  readonly paths: CliPaths;
}

export type ResolveCliConfigResult =
  | { readonly ok: true; readonly config: ResolvedCliConfig }
  | { readonly ok: false; readonly failure: CliFailure };

export interface ResolveCliConfigOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly realHomeDir?: string;
  readonly orcaHomeOverride?: string;
  readonly urlOverride?: string;
  readonly portOverride?: string;
  readonly portPurpose?: PortPurpose;
  readonly readFileOutcome?: (filePath: string) => Promise<ReadFileOutcome>;
  readonly translator?: CliTranslator;
}

function parseUrlString(raw: string): URL | null {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch (err: unknown) {
    if (err instanceof TypeError) return null;
    throw err;
  }
}

function unreadableConfigFailure(
  fsErrorCode: string,
  aiHint: "fix_input" | "report_internal_error",
  translator?: CliTranslator,
): CliFailure {
  return buildCliFailure({
    code: "INVALID_INPUT",
    params: { fsErrorCode },
    retryable: false,
    aiHint,
    detailKey: CLI_DETAIL_I18N_KEYS.CONFIG_UNREADABLE,
    ...(translator !== undefined ? { translator } : {}),
  });
}

type TomlOverrideResult =
  | { readonly ok: true; readonly text: string | null; readonly data: Record<string, unknown> | null; readonly filePort: number | null }
  | { readonly ok: false; readonly failure: CliFailure };

async function loadOverrideTomlLayer(
  options: ResolveCliConfigOptions,
  paths: CliPaths,
  readFileOutcome: (filePath: string) => Promise<ReadFileOutcome>,
): Promise<TomlOverrideResult> {
  const guarded = await readFileOutcomeWithGuard(paths.configFilePath, readFileOutcome, options.translator);
  if (!guarded.ok) return guarded;
  const overrideRead = guarded.outcome;
  if (!overrideRead.ok) {
    return overrideRead.kind === "fs_error"
      ? { ok: false, failure: unreadableConfigFailure(overrideRead.code, "fix_input", options.translator) }
      : { ok: true, text: null, data: null, filePort: null };
  }
  const parsed = parseTomlLayer(CONFIG_FILE_NAME, overrideRead.text, options.translator);
  if (!parsed.ok) return parsed;
  const validated = validateTomlSchema(CONFIG_FILE_NAME, overrideRead.text, parsed.data, CliOverrideTomlSchema, options.translator);
  if (!validated.ok) return validated;
  return { ok: true, text: overrideRead.text, data: parsed.data, filePort: validated.data.server?.port ?? null };
}

async function validateConfiguredModelRoles(
  models: readonly { readonly role: string }[] | undefined,
  configFilePath: string,
  sourceLabel: string,
  sourceText: string,
  readFileOutcome: (filePath: string) => Promise<ReadFileOutcome>,
  translator?: CliTranslator,
): Promise<CliFailure | null> {
  if (models === undefined || models.length === 0) return null;
  const orchPath = join(dirname(configFilePath), ORCHESTRATION_OVERRIDE_FILE_NAME);
  const orchRead = await readFileOutcome(orchPath);
  if (!orchRead.ok && orchRead.kind === "fs_error") {
    return unreadableConfigFailure(orchRead.code, "fix_input", translator);
  }
  const roleIds = resolveEffectiveOrchestrationRoleIds(
    orchRead.ok ? { localOverrideToml: orchRead.text, localOverridePath: orchPath } : undefined,
  );
  for (let i = 0; i < models.length; i += 1) {
    const model = models[i];
    if (model !== undefined && !roleIds.has(model.role)) {
      return buildConfigFailure({
        source: sourceLabel,
        line: findTomlFieldLine(sourceText, ["models", i, "role"]),
        field: `models.${String(i)}.role`,
        reason: `Unknown role "${model.role}" (not defined in orchestration role table)`,
        hint: `Use a role id from orchestration-tables.toml or define [roles.${model.role}] in ${ORCHESTRATION_OVERRIDE_FILE_NAME}.`,
        ...(translator !== undefined ? { translator } : {}),
      });
    }
  }
  return null;
}

function buildRemoteAliasFailure(params: {
  readonly issue: { readonly source: string; readonly key: string; readonly message: string; readonly hint: string } | undefined;
  readonly defaultsText: string;
  readonly overrideText: string | null;
  readonly translator?: CliTranslator;
}): CliFailure {
  const source = params.issue?.source ?? CONFIG_FILE_NAME;
  const text = source === "defaults.toml" ? params.defaultsText : (params.overrideText ?? "");
  const safeKey =
    params.issue === undefined ? "" : sanitizeConfigKeySegment(params.issue.key);
  return buildConfigFailure({
    source,
    line:
      params.issue !== undefined
        ? findTomlFieldLine(text, ["projects", "remote_aliases", params.issue.key])
        : null,
    field:
      safeKey.length > 0
        ? `projects.remote_aliases.${safeKey}`
        : "projects.remote_aliases",
    reason: sanitizeConfigErrorText(
      params.issue?.message ?? "Invalid remote alias mapping",
    ),
    hint:
      params.issue?.hint ??
      "Remove or update entries in [projects.remote_aliases] so aliases are valid and acyclic.",
    ...(params.translator !== undefined ? { translator: params.translator } : {}),
  });
}

export function mergeLayeredProjectsAliases(params: {
  readonly defaultsData: Record<string, unknown>;
  readonly defaultsText: string;
  readonly overrideData: Record<string, unknown>;
  readonly overrideText: string | null;
  readonly merged: Record<string, unknown>;
  readonly translator?: CliTranslator;
}):
  | { readonly ok: true; readonly merged: Record<string, unknown> }
  | { readonly ok: false; readonly failure: CliFailure } {
  const resolved = resolveLayeredProjectsAliases([
    { source: "defaults.toml", config: params.defaultsData },
    { source: CONFIG_FILE_NAME, config: params.overrideData },
  ]);
  if (!resolved.ok) {
    return {
      ok: false,
      failure: buildRemoteAliasFailure({
        issue: resolved.issues[0],
        defaultsText: params.defaultsText,
        overrideText: params.overrideText,
        ...(params.translator !== undefined ? { translator: params.translator } : {}),
      }),
    };
  }
  if (Object.keys(resolved.mergedRaw).length === 0) {
    return { ok: true, merged: params.merged };
  }
  const existingProjects = params.merged["projects"];
  const baseProjects =
    typeof existingProjects === "object" &&
    existingProjects !== null &&
    !Array.isArray(existingProjects)
      ? Object.fromEntries(Object.entries(existingProjects))
      : {};
  return {
    ok: true,
    merged: {
      ...params.merged,
      projects: {
        ...baseProjects,
        remote_aliases: resolved.mergedRaw,
      },
    },
  };
}

async function loadLayeredTomlConfig(
  options: ResolveCliConfigOptions,
  paths: CliPaths,
  readFileOutcome: (filePath: string) => Promise<ReadFileOutcome>,
): Promise<
  | { readonly ok: true; readonly filePort: number | null; readonly defaultPort: number; readonly tailscaleBin: string; readonly overrideText: string | null }
  | { readonly ok: false; readonly failure: CliFailure }
> {
  const defaultsRead = await defaultReadFileOutcome(DEFAULTS_TOML_PATH);
  if (!defaultsRead.ok) {
    return { ok: false, failure: unreadableConfigFailure(defaultsRead.code, "report_internal_error", options.translator) };
  }
  const defaultsParsed = parseTomlLayer("defaults.toml", defaultsRead.text, options.translator);
  if (!defaultsParsed.ok) return defaultsParsed;
  const override = await loadOverrideTomlLayer(options, paths, readFileOutcome);
  if (!override.ok) return override;
  const rawMerged = override.data !== null ? mergeConfigRecords(defaultsParsed.data, override.data) : defaultsParsed.data;
  const aliasMerged =
    override.data !== null
      ? mergeLayeredProjectsAliases({
          defaultsData: defaultsParsed.data,
          defaultsText: defaultsRead.text,
          overrideData: override.data,
          overrideText: override.text,
          merged: rawMerged,
          ...(options.translator !== undefined ? { translator: options.translator } : {}),
        })
      : { ok: true as const, merged: rawMerged };
  if (!aliasMerged.ok) return aliasMerged;
  const sourceLabel = override.text !== null ? CONFIG_FILE_NAME : "defaults.toml";
  const sourceText = override.text ?? defaultsRead.text;
  const validatedMerged = validateTomlSchema(
    sourceLabel,
    sourceText,
    aliasMerged.merged,
    CliMergedTomlSchema,
    options.translator,
  );
  if (!validatedMerged.ok) return validatedMerged;
  const roleFailure = await validateConfiguredModelRoles(validatedMerged.data.models, paths.configFilePath, sourceLabel, sourceText, readFileOutcome, options.translator);
  if (roleFailure !== null) return { ok: false, failure: roleFailure };
  return {
    ok: true,
    filePort: override.filePort,
    defaultPort: validatedMerged.data.server.port,
    tailscaleBin: validatedMerged.data.tailscale.bin,
    overrideText: override.text,
  };
}

function buildUrlConfig(
  explicitUrl: string,
  paths: CliPaths,
  tailscaleBin = DEFAULT_TAILSCALE_BIN,
  translator?: CliTranslator,
): ResolveCliConfigResult {
  const translate = translator ?? defaultCliTranslator;
  const parsedUrl = parseUrlString(explicitUrl);
  if (parsedUrl === null) {
    return {
      ok: false,
      failure: buildConfigFailure({
        source: "ORCA_URL",
        line: null,
        field: "url",
        reason: translate(CLI_DETAIL_I18N_KEYS.CONFIG_REASON_INVALID_URL),
        hint: translate(CLI_DETAIL_I18N_KEYS.CONFIG_HINT_INVALID_URL, { port: DEFAULT_PORT }),
        ...(translator !== undefined ? { translator } : {}),
      }),
    };
  }
  const baseUrl = parsedUrl.origin;
  const port = parsedUrl.port.length > 0 ? Number.parseInt(parsedUrl.port, 10) : parsedUrl.protocol === "https:" ? 443 : 80;
  return {
    ok: true,
    config: { host: LOOPBACK_HOST, port, apiPrefix: API_PREFIX, baseUrl, apiBaseUrl: `${baseUrl}${API_PREFIX}`, tailscaleBin, paths },
  };
}

function resolveConfiguredPort(
  options: ResolveCliConfigOptions,
  paths: CliPaths,
  layered: { readonly filePort: number | null; readonly defaultPort: number; readonly overrideText: string | null },
): { readonly ok: true; readonly port: number } | { readonly ok: false; readonly failure: CliFailure } {
  const translate = options.translator ?? defaultCliTranslator;
  const portRes = resolveRuntimePort({
    purpose: options.portPurpose ?? "connect",
    env: options.env,
    paths,
    ...(options.portOverride !== undefined ? { portOverride: options.portOverride } : {}),
    filePort: layered.filePort,
    defaultPort: layered.defaultPort,
  });
  if (portRes.ok) return { ok: true, port: portRes.port };
  const source = portRes.source === "cli_flag" ? "--port" : portRes.source === "env" ? ORCA_PORT_ENV : CONFIG_FILE_NAME;
  const line = portRes.source === "config_file" && layered.overrideText !== null ? findTomlFieldLine(layered.overrideText, ["server", "port"]) : null;
  return {
    ok: false,
    failure: buildConfigFailure({
      source,
      line,
      field: "server.port",
      reason: translate(CLI_DETAIL_I18N_KEYS.CONFIG_REASON_INVALID_PORT_VALUE, { value: portRes.rawValue }),
      hint: translate(CLI_DETAIL_I18N_KEYS.CONFIG_HINT_SERVER_PORT),
      ...(options.translator !== undefined ? { translator: options.translator } : {}),
    }),
  };
}

function buildLoopbackConfig(port: number, paths: CliPaths, tailscaleBin = DEFAULT_TAILSCALE_BIN): ResolveCliConfigResult {
  const baseUrl = `http://${LOOPBACK_HOST}:${String(port)}`;
  return {
    ok: true,
    config: { host: LOOPBACK_HOST, port, apiPrefix: API_PREFIX, baseUrl, apiBaseUrl: `${baseUrl}${API_PREFIX}`, tailscaleBin, paths },
  };
}

export async function resolveCliConfig(options: ResolveCliConfigOptions): Promise<ResolveCliConfigResult> {
  const paths = resolveCliPaths(options.env, options.homeDir, options.orcaHomeOverride);
  const readFileOutcome = options.readFileOutcome ?? defaultReadFileOutcome;
  const layered = await loadLayeredTomlConfig(options, paths, readFileOutcome);
  if (!layered.ok) return layered;
  const tailscaleBin = readNonEmptyEnv(options.env, ORCA_TAILSCALE_BIN_ENV) ?? layered.tailscaleBin;

  if (options.portOverride !== undefined) {
    const explicitPort = resolveConfiguredPort(options, paths, layered);
    if (!explicitPort.ok) return explicitPort;
    if (options.urlOverride === undefined) return buildLoopbackConfig(explicitPort.port, paths, tailscaleBin);
  }
  const explicitUrl = options.urlOverride ?? readNonEmptyEnv(options.env, "ORCA_URL");
  if (explicitUrl !== undefined) return buildUrlConfig(explicitUrl, paths, tailscaleBin, options.translator);
  const portResult = resolveConfiguredPort(options, paths, layered);
  return portResult.ok ? buildLoopbackConfig(portResult.port, paths, tailscaleBin) : portResult;
}
