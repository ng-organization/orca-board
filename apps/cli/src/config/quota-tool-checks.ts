import {
  QUOTA_PROVIDERS,
  type DiagnosticCheckItem,
  type QuotaProvider,
  type QuotaToolConfig,
} from "@orca-board/contract";
import {
  CONFIG_FILE_NAME,
  findExecutableOnPath,
  isExecutableRegularFile,
  patchConfigTomlPaths,
  type ConfigPathEntry,
} from "@orca-board/host-runtime";
import { CLI_DETAIL_I18N_KEYS, type CliTranslator } from "../shared/messages.ts";
import type { ResolvedCliConfig } from "./config.ts";

const PROVIDER_DISPLAY_NAMES: Readonly<Record<QuotaProvider, string>> = {
  claude_code: "Claude Code",
  agy: "AGY",
  codex: "Codex",
};

interface PendingQuotaWrite {
  readonly provider: QuotaProvider;
  readonly entry: ConfigPathEntry;
  readonly toolName: string;
}

function quotaCheckId(provider: QuotaProvider): string {
  return `quota_tool_${provider}`;
}

function resolveToolDisplayName(provider: QuotaProvider, tool: QuotaToolConfig | undefined): string {
  return tool?.tool_name ?? tool?.query_command?.[0] ?? provider;
}

function isConfiguredCommandExecutable(command: readonly string[], pathText: string | undefined): boolean {
  const bin = command[0];
  if (bin === undefined || bin.trim().length === 0) return false;
  if (bin.includes("/") || bin.includes("\\")) return isExecutableRegularFile(bin);
  return findExecutableOnPath(bin, pathText) !== null;
}

function probeToolCommand(
  tool: QuotaToolConfig | undefined,
  pathText: string | undefined,
): readonly string[] | null {
  const queryCommand = tool?.query_command;
  const bin = queryCommand?.[0];
  if (queryCommand === undefined || bin === undefined) return null;
  const detectedPath = findExecutableOnPath(bin, pathText);
  if (detectedPath === null) return null;
  return [detectedPath, ...queryCommand.slice(1)];
}

function buildNoPublicToolCheck(provider: QuotaProvider, translator: CliTranslator): DiagnosticCheckItem {
  return {
    id: quotaCheckId(provider),
    status: "not_applicable",
    summary: translator(CLI_DETAIL_I18N_KEYS.QUOTA_NO_PUBLIC_TOOL, {
      provider: PROVIDER_DISPLAY_NAMES[provider],
    }),
    data: { provider, state: "no_public_tool" },
  };
}

function buildPendingWriteCheck(params: {
  readonly provider: QuotaProvider;
  readonly displayName: string;
  readonly pending: PendingQuotaWrite;
  readonly updatedKeys: ReadonlySet<string>;
  readonly translator: CliTranslator;
}): DiagnosticCheckItem {
  const { provider, displayName, pending, updatedKeys, translator } = params;
  const key = `${pending.entry.section}.${pending.entry.key}`;
  if (updatedKeys.has(key)) {
    return {
      id: quotaCheckId(provider),
      status: "pass",
      summary: translator(CLI_DETAIL_I18N_KEYS.SETUP_QUOTA_CONFIGURED, {
        provider: displayName,
        file: CONFIG_FILE_NAME,
      }),
      data: { provider, state: "configured", key, toolName: pending.toolName },
    };
  }
  return {
    id: quotaCheckId(provider),
    status: "warn",
    summary: translator(CLI_DETAIL_I18N_KEYS.SETUP_QUOTA_WRITE_SKIPPED, {
      provider: displayName,
      toolName: pending.toolName,
      file: CONFIG_FILE_NAME,
    }),
    hint: translator(CLI_DETAIL_I18N_KEYS.SETUP_QUOTA_WRITE_SKIPPED_HINT, {
      file: CONFIG_FILE_NAME,
      providerKey: provider,
    }),
    data: { provider, state: "write_skipped", toolName: pending.toolName },
  };
}

function buildSetupProviderCheck(params: {
  readonly provider: QuotaProvider;
  readonly configured: readonly string[] | undefined;
  readonly tool: QuotaToolConfig | undefined;
  readonly pending: PendingQuotaWrite | undefined;
  readonly updatedKeys: ReadonlySet<string>;
  readonly translator: CliTranslator;
}): DiagnosticCheckItem {
  const { provider, configured, tool, pending, updatedKeys, translator } = params;
  const displayName = PROVIDER_DISPLAY_NAMES[provider];
  if (configured !== undefined) {
    return {
      id: quotaCheckId(provider),
      status: "pass",
      summary: translator(CLI_DETAIL_I18N_KEYS.SETUP_QUOTA_PRESERVED, { provider: displayName }),
      data: { provider, state: "preserved" },
    };
  }
  if (pending !== undefined) {
    return buildPendingWriteCheck({ provider, displayName, pending, updatedKeys, translator });
  }
  if (tool?.install_command !== undefined) {
    const toolName = resolveToolDisplayName(provider, tool);
    return {
      id: quotaCheckId(provider),
      status: "warn",
      summary: translator(CLI_DETAIL_I18N_KEYS.SETUP_QUOTA_MISSING_TOOL, {
        provider: displayName,
        toolName,
        installCommand: tool.install_command,
      }),
      hint: translator(CLI_DETAIL_I18N_KEYS.SETUP_QUOTA_MISSING_TOOL_HINT),
      data: { provider, state: "missing_tool", toolName, installCommand: tool.install_command },
    };
  }
  return buildNoPublicToolCheck(provider, translator);
}

/**
 * Probes recognized local quota CLI tools for `orca setup`, writes missing
 * `[providers.<provider>].quota_command` entries into the local `config.toml`
 * without overwriting existing user configuration, and reports per-provider results.
 */
export function runQuotaToolsSetupStep(params: {
  readonly config: ResolvedCliConfig;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly translator: CliTranslator;
}): readonly DiagnosticCheckItem[] {
  const { config, env, translator } = params;
  const pathText = env["PATH"];
  const pendingByProvider = new Map<QuotaProvider, PendingQuotaWrite>();
  const entries: ConfigPathEntry[] = [];

  for (const provider of QUOTA_PROVIDERS) {
    if (config.localQuotaCommands[provider] !== undefined) continue;
    const tool = config.quotaTools[provider];
    const detectedCommand = probeToolCommand(tool, pathText);
    if (detectedCommand === null) continue;
    const entry: ConfigPathEntry = {
      section: `providers.${provider}`,
      key: "quota_command",
      value: detectedCommand,
    };
    entries.push(entry);
    pendingByProvider.set(provider, {
      provider,
      entry,
      toolName: resolveToolDisplayName(provider, tool),
    });
  }

  const updatedKeys =
    entries.length > 0
      ? new Set(patchConfigTomlPaths(config.paths.configFilePath, entries).updatedKeys)
      : new Set<string>();

  return QUOTA_PROVIDERS.map((provider) =>
    buildSetupProviderCheck({
      provider,
      configured: config.localQuotaCommands[provider],
      tool: config.quotaTools[provider],
      pending: pendingByProvider.get(provider),
      updatedKeys,
      translator,
    }),
  );
}

function buildConfiguredDoctorCheck(params: {
  readonly provider: QuotaProvider;
  readonly displayName: string;
  readonly configured: readonly string[];
  readonly tool: QuotaToolConfig | undefined;
  readonly pathText: string | undefined;
  readonly translator: CliTranslator;
}): DiagnosticCheckItem {
  const { provider, displayName, configured, tool, pathText, translator } = params;
  if (isConfiguredCommandExecutable(configured, pathText)) {
    return {
      id: quotaCheckId(provider),
      status: "pass",
      summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_QUOTA_CONFIGURED_OK, { provider: displayName }),
      data: { provider, state: "configured" },
    };
  }
  if (tool?.install_command !== undefined) {
    const toolName = resolveToolDisplayName(provider, tool);
    return {
      id: quotaCheckId(provider),
      status: "warn",
      summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_QUOTA_CONFIGURED_MISSING_WITH_INSTALL, {
        provider: displayName,
        toolName,
        installCommand: tool.install_command,
      }),
      data: { provider, state: "configured_missing_bin", toolName, installCommand: tool.install_command },
    };
  }
  return {
    id: quotaCheckId(provider),
    status: "warn",
    summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_QUOTA_CONFIGURED_MISSING, { provider: displayName }),
    data: { provider, state: "configured_missing_bin" },
  };
}

function buildDoctorProviderCheck(params: {
  readonly provider: QuotaProvider;
  readonly configured: readonly string[] | undefined;
  readonly tool: QuotaToolConfig | undefined;
  readonly pathText: string | undefined;
  readonly translator: CliTranslator;
}): DiagnosticCheckItem {
  const { provider, configured, tool, pathText, translator } = params;
  const displayName = PROVIDER_DISPLAY_NAMES[provider];
  if (configured !== undefined) {
    return buildConfiguredDoctorCheck({ provider, displayName, configured, tool, pathText, translator });
  }
  if (probeToolCommand(tool, pathText) !== null) {
    const toolName = resolveToolDisplayName(provider, tool);
    return {
      id: quotaCheckId(provider),
      status: "warn",
      summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_QUOTA_DETECTED_UNCONFIGURED, {
        provider: displayName,
        toolName,
        file: CONFIG_FILE_NAME,
      }),
      data: { provider, state: "detected_unconfigured", toolName },
    };
  }
  if (tool?.install_command !== undefined) {
    const toolName = resolveToolDisplayName(provider, tool);
    return {
      id: quotaCheckId(provider),
      status: "warn",
      summary: translator(CLI_DETAIL_I18N_KEYS.DOCTOR_QUOTA_MISSING_TOOL, {
        provider: displayName,
        toolName,
        installCommand: tool.install_command,
      }),
      data: { provider, state: "missing_tool", toolName, installCommand: tool.install_command },
    };
  }
  return buildNoPublicToolCheck(provider, translator);
}

/**
 * Strictly read-only quota tool diagnostics for `orca doctor`. Never writes
 * files, never executes quota commands or installers, and never hits the network.
 */
export function buildQuotaToolDoctorChecks(params: {
  readonly config: ResolvedCliConfig;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly translator: CliTranslator;
}): readonly DiagnosticCheckItem[] {
  const { config, env, translator } = params;
  const pathText = env["PATH"];
  return QUOTA_PROVIDERS.map((provider) =>
    buildDoctorProviderCheck({
      provider,
      configured: config.localQuotaCommands[provider],
      tool: config.quotaTools[provider],
      pathText,
      translator,
    }),
  );
}
