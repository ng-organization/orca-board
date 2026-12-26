import { parseArgs } from "node:util";
import { AI_PROGRAM_BIN_KEYS, type DiagnosticCheckItem, type SetupCommandReport } from "@orca-board/contract";
import {
  CONFIG_FILE_NAME, DEFAULT_SERVER_PORT, patchConfigTomlPaths, refreshClaudeStatuslineIfManaged,
  resolveExecutablePath, resolveInstallPaths, resolveRuntimePaths, type ConfigPathEntry,
} from "@orca-board/host-runtime";
import { formatBuiltinCommandHelp, invalidOptionFailure, type GlobalCliFlags } from "../api-definition/arg-router.ts";
import { runClaudeStatuslineSetupCheck } from "../claude-statusline/claude-statusline-checks.ts";
import type { ResolvedCliConfig, ResolveCliConfigResult } from "../config/config.ts";
import { runQuotaToolsSetupStep } from "../config/quota-tool-checks.ts";
import type { TailscaleCommandRunner } from "../pairing/tailscale.ts";
import { CLI_EXIT_CODES, type CliExitCode } from "../shared/exit-codes.ts";
import { CLI_DETAIL_I18N_KEYS, defaultCliTranslator, type CliFailure, type CliTranslator } from "../shared/messages.ts";
import { DEFAULT_SERVICE_READY_TIMEOUT_MS } from "../system-service/service-command.ts";
import type { ServicePlatformAdapter } from "../system-service/service-platform.ts";
import { buildReleaseServiceOpContext } from "./extract.ts";
import { executeSetupAdopt } from "./setup-adopt.ts";
import { runHcCheckStep, runInstallShimsStep, runServiceStep, runTailscaleCheckStep } from "../config/setup-checks.ts";

const AI_CANDIDATE_BINS: readonly string[] = [...AI_PROGRAM_BIN_KEYS].sort();

interface ParsedSetupArgs {
  readonly help: false; readonly nonInteractive: boolean; readonly json: boolean; readonly adopt: boolean;
  readonly fromCheckout?: string; readonly skipService: boolean; readonly skipTailscale: boolean;
  readonly skipPair: boolean; readonly skipClaudeStatusline: boolean; readonly refreshClaudeStatusline: boolean;
  readonly claudeConfigDir?: string; readonly orcaHomeOverride?: string; readonly portOverride?: string;
  readonly timeoutMs?: number;
}

type SetupCommandArgsResult =
  | { readonly ok: true; readonly help: true }
  | { readonly ok: true; readonly help: false; readonly data: ParsedSetupArgs }
  | { readonly ok: false; readonly failure: CliFailure };

function parseOptionalTimeout(
  raw: string | undefined,
  translator?: CliTranslator,
): { readonly ok: true; readonly value: number | undefined } | { readonly ok: false; readonly failure: CliFailure } {
  if (raw === undefined) return { ok: true, value: undefined };
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return { ok: false, failure: invalidOptionFailure("timeout-ms", "expected_integer", translator) };
  const value = Number.parseInt(trimmed, 10);
  if (value < 500 || value > 120_000) return { ok: false, failure: invalidOptionFailure("timeout-ms", "out_of_range", translator) };
  return { ok: true, value };
}

function parseSetupCommandArgs(args: readonly string[], translator?: CliTranslator): SetupCommandArgsResult {
  try {
    const parsed = parseArgs({
      args: [...args],
      options: {
        help: { type: "boolean", short: "h" }, "non-interactive": { type: "boolean" }, json: { type: "boolean" },
        adopt: { type: "boolean" }, "from-checkout": { type: "string" }, "skip-service": { type: "boolean" },
        "skip-tailscale": { type: "boolean" }, "skip-pair": { type: "boolean" },
        "skip-claude-statusline": { type: "boolean" }, "refresh-claude-statusline": { type: "boolean" },
        "claude-config-dir": { type: "string" }, "orca-home": { type: "string" }, port: { type: "string" },
        "timeout-ms": { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    });
    if (parsed.values.help === true) return { ok: true, help: true };
    const timeout = parseOptionalTimeout(parsed.values["timeout-ms"], translator);
    if (!timeout.ok) return timeout;
    const {
      "from-checkout": fromCheckout,
      "claude-config-dir": claudeConfigDir,
      "orca-home": orcaHomeOverride,
      port: portOverride,
    } = parsed.values;
    return {
      ok: true,
      help: false,
      data: {
        help: false, nonInteractive: parsed.values["non-interactive"] === true, json: parsed.values.json === true,
        adopt: parsed.values.adopt === true, ...(fromCheckout !== undefined ? { fromCheckout } : {}),
        skipService: parsed.values["skip-service"] === true, skipTailscale: parsed.values["skip-tailscale"] === true,
        skipPair: parsed.values["skip-pair"] === true, skipClaudeStatusline: parsed.values["skip-claude-statusline"] === true,
        refreshClaudeStatusline: parsed.values["refresh-claude-statusline"] === true,
        ...(claudeConfigDir !== undefined ? { claudeConfigDir } : {}),
        ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}),
        ...(portOverride !== undefined ? { portOverride } : {}),
        ...(timeout.value !== undefined ? { timeoutMs: timeout.value } : {}),
      },
    };
  } catch (err: unknown) {
    return { ok: false, failure: invalidOptionFailure("args", err instanceof Error ? err.message : "parse_error", translator) };
  }
}

function formatSetupHelp(contractVersion: string, translator: CliTranslator = defaultCliTranslator): string {
  return formatBuiltinCommandHelp(
    "setup [options]",
    CLI_DETAIL_I18N_KEYS.COMMAND_SETUP_SUMMARY,
    [
      `  --non-interactive         ${translator(CLI_DETAIL_I18N_KEYS.OPTION_NON_INTERACTIVE)}`, `  --json                    ${translator(CLI_DETAIL_I18N_KEYS.OPTION_JSON)}`,
      `  --adopt                   ${translator(CLI_DETAIL_I18N_KEYS.OPTION_ADOPT)}`, `  --from-checkout <path>    ${translator(CLI_DETAIL_I18N_KEYS.OPTION_FROM_CHECKOUT)}`,
      `  --skip-service            ${translator(CLI_DETAIL_I18N_KEYS.OPTION_SKIP_SERVICE)}`, `  --skip-tailscale          ${translator(CLI_DETAIL_I18N_KEYS.OPTION_SKIP_TAILSCALE)}`,
      `  --skip-pair               ${translator(CLI_DETAIL_I18N_KEYS.OPTION_SKIP_PAIR)}`, `  --skip-claude-statusline  ${translator(CLI_DETAIL_I18N_KEYS.OPTION_SKIP_CLAUDE_STATUSLINE)}`,
      `  --claude-config-dir <dir> ${translator(CLI_DETAIL_I18N_KEYS.OPTION_CLAUDE_CONFIG_DIR)}`, `  --orca-home <dir>         ${translator(CLI_DETAIL_I18N_KEYS.OPTION_ORCA_HOME)}`,
      `  --port <port>             ${translator(CLI_DETAIL_I18N_KEYS.OPTION_PORT, { port: DEFAULT_SERVER_PORT })}`, `  --timeout-ms <ms>         ${translator(CLI_DETAIL_I18N_KEYS.OPTION_TIMEOUT_MS, { timeoutMs: DEFAULT_SERVICE_READY_TIMEOUT_MS })}`,
    ],
    contractVersion,
    translator,
  );
}

export function formatUpgradeHelp(contractVersion: string, tr: CliTranslator = defaultCliTranslator): string {
  return formatBuiltinCommandHelp(
    "upgrade [options]",
    CLI_DETAIL_I18N_KEYS.COMMAND_UPGRADE_SUMMARY,
    [
      `  --archive <file>        ${tr(CLI_DETAIL_I18N_KEYS.OPTION_ARCHIVE)}`, `  --manifest <file>       ${tr(CLI_DETAIL_I18N_KEYS.OPTION_MANIFEST)}`,
      `  --signature <file>      ${tr(CLI_DETAIL_I18N_KEYS.OPTION_SIGNATURE)}`, `  --from-checkout <path>  ${tr(CLI_DETAIL_I18N_KEYS.OPTION_FROM_CHECKOUT)}`,
      `  --rollback              ${tr(CLI_DETAIL_I18N_KEYS.OPTION_ROLLBACK)}`, `  --resume                ${tr(CLI_DETAIL_I18N_KEYS.OPTION_RESUME)}`,
      `  -y, --yes               ${tr(CLI_DETAIL_I18N_KEYS.OPTION_YES)}`, `  --json                  ${tr(CLI_DETAIL_I18N_KEYS.OPTION_JSON)}`,
      `  --orca-home <dir>       ${tr(CLI_DETAIL_I18N_KEYS.OPTION_ORCA_HOME)}`, `  --port <port>           ${tr(CLI_DETAIL_I18N_KEYS.OPTION_PORT, { port: DEFAULT_SERVER_PORT })}`,
      `  --timeout-ms <ms>       ${tr(CLI_DETAIL_I18N_KEYS.OPTION_TIMEOUT_MS, { timeoutMs: DEFAULT_SERVICE_READY_TIMEOUT_MS })}`,
    ],
    contractVersion,
    tr,
  );
}

export function formatUninstallHelp(contractVersion: string, tr: CliTranslator = defaultCliTranslator): string {
  return formatBuiltinCommandHelp(
    "uninstall [options]",
    CLI_DETAIL_I18N_KEYS.COMMAND_UNINSTALL_SUMMARY,
    [
      `  --purge             ${tr(CLI_DETAIL_I18N_KEYS.OPTION_PURGE)}`, `  -y, --yes           ${tr(CLI_DETAIL_I18N_KEYS.OPTION_YES)}`,
      `  --json              ${tr(CLI_DETAIL_I18N_KEYS.OPTION_JSON)}`, `  --orca-home <dir>   ${tr(CLI_DETAIL_I18N_KEYS.OPTION_ORCA_HOME)}`,
      `  --port <port>       ${tr(CLI_DETAIL_I18N_KEYS.OPTION_PORT, { port: DEFAULT_SERVER_PORT })}`,
    ],
    contractVersion,
    tr,
  );
}

function findSetupExecutable(
  bin: string,
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
  configuredPath?: string,
): string | null {
  return resolveExecutablePath(bin, {
    ...(configuredPath !== undefined ? { configuredPath } : {}),
    pathText: env["PATH"],
    env,
    homeDir,
    includeWellKnownDirs: true,
  });
}

function runAiProgramsCheckStep(
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
  aiPrograms: ResolvedCliConfig["aiPrograms"],
  translator: CliTranslator,
): DiagnosticCheckItem {
  const found = AI_CANDIDATE_BINS.filter((bin) => {
    const key = bin === "claude" || bin === "agy" || bin === "codex" ? bin : undefined;
    return findSetupExecutable(bin, env, homeDir, key !== undefined ? aiPrograms[key] : undefined) !== null;
  });
  if (found.length === 0) {
    return {
      id: "ai_programs", status: "fail",
      summary: translator(CLI_DETAIL_I18N_KEYS.SETUP_AI_NONE),
      hint: translator(CLI_DETAIL_I18N_KEYS.SETUP_AI_NONE_HINT, { candidates: AI_CANDIDATE_BINS.join(", ") }),
      data: { found },
    };
  }
  if (found.length === 1) {
    const name = found[0] ?? "";
    return {
      id: "ai_programs", status: "warn",
      summary: translator(CLI_DETAIL_I18N_KEYS.SETUP_AI_SINGLE, { name }),
      hint: translator(CLI_DETAIL_I18N_KEYS.SETUP_AI_SINGLE_HINT, { name }),
      data: { found },
    };
  }
  return {
    id: "ai_programs", status: "pass",
    summary: translator(CLI_DETAIL_I18N_KEYS.SETUP_AI_OK, { count: found.length, names: found.join(", ") }),
    data: { found },
  };
}

function runConfigPathsStep(
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
  configFile: string,
  translator: CliTranslator,
): DiagnosticCheckItem {
  const entries: ConfigPathEntry[] = [];
  const hcPath = findSetupExecutable("hc", env, homeDir);
  if (hcPath !== null) entries.push({ section: "herdr", key: "bin", value: hcPath });
  const tsPath = findSetupExecutable("tailscale", env, homeDir);
  if (tsPath !== null) entries.push({ section: "tailscale", key: "bin", value: tsPath });
  for (const bin of AI_PROGRAM_BIN_KEYS) {
    const binPath = findSetupExecutable(bin, env, homeDir);
    if (binPath !== null) entries.push({ section: "ai_programs", key: bin, value: binPath });
  }
  const patched = patchConfigTomlPaths(configFile, entries);
  const summary = patched.changed
    ? translator(CLI_DETAIL_I18N_KEYS.SETUP_CONFIG_UPDATED, { file: CONFIG_FILE_NAME, keys: patched.updatedKeys.join(", ") })
    : translator(CLI_DETAIL_I18N_KEYS.SETUP_CONFIG_UNCHANGED, { file: CONFIG_FILE_NAME });
  return { id: "config_paths", status: "pass", summary, data: { updatedKeys: patched.updatedKeys } };
}

interface ExecuteSetupCommandOptions {
  readonly args: ParsedSetupArgs;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly realHomeDir: string;
  readonly config: ResolvedCliConfig;
  readonly adapter: ServicePlatformAdapter;
  readonly runTailscaleCommand: TailscaleCommandRunner;
  readonly isInteractiveTty: boolean;
  readonly confirmPrompt: (message: string) => Promise<boolean>;
  readonly translator: CliTranslator;
}

function buildPairStep(args: ParsedSetupArgs, translator: CliTranslator): DiagnosticCheckItem {
  if (args.skipPair) return { id: "pair", status: "not_applicable", summary: translator(CLI_DETAIL_I18N_KEYS.SETUP_PAIR_SKIPPED) };
  return { id: "pair", status: "pass", summary: translator(CLI_DETAIL_I18N_KEYS.SETUP_PAIR_GUIDE) };
}

async function executeSetupCommand(options: ExecuteSetupCommandOptions): Promise<SetupCommandReport> {
  const { args, env, homeDir, realHomeDir, config, adapter, runTailscaleCommand, translator } = options;
  const optHome = args.orcaHomeOverride !== undefined ? { orcaHomeOverride: args.orcaHomeOverride } : {};
  if (args.adopt) {
    return executeSetupAdopt({
      env, homeDir, config, adapter, translator, ...optHome,
      ...(args.fromCheckout !== undefined ? { fromCheckout: args.fromCheckout } : {}),
      ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
    });
  }
  const installPaths = resolveInstallPaths({ env, homeDir, ...optHome });
  const hcCheck = await runHcCheckStep(adapter, env, translator, { homeDir, configuredHcBin: config.herdrBin });
  const aiCheck = runAiProgramsCheckStep(env, homeDir, config.aiPrograms, translator);
  const shimCheck = await runInstallShimsStep({ env, homeDir, adapter, translator, ...optHome });
  const configCheck = runConfigPathsStep(env, homeDir, config.paths.configFilePath, translator);
  const quotaChecks = runQuotaToolsSetupStep({ config, env, translator });
  const serviceStep = await runServiceStep({
    env, homeDir, config, adapter, translator, ...optHome,
    ...(args.portOverride !== undefined ? { portOverride: args.portOverride } : {}),
    ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
    skipService: args.skipService,
  });
  const svcCtxRes = await buildReleaseServiceOpContext({ env, homeDir, installRoot: installPaths.installRoot, ...optHome, fallbackPort: config.port, adapter, translator });
  const statuslineCheck = await runClaudeStatuslineSetupCheck({
    installPaths, runtimePaths: resolveRuntimePaths({ env, homeDir, ...optHome }),
    serviceStateDir: svcCtxRes.ok ? svcCtxRes.serviceStateDir : null, env, homeDir, ...optHome,
    ...(config.aiPrograms.claude !== undefined ? { configuredClaudePath: config.aiPrograms.claude } : {}),
    ...(args.claudeConfigDir !== undefined ? { claudeConfigDirOverride: args.claudeConfigDir } : {}),
    skip: args.skipClaudeStatusline, isInteractiveTty: options.isInteractiveTty,
    nonInteractive: args.nonInteractive, confirmPrompt: options.confirmPrompt, translator,
  });
  const extraHomeDirs = config.paths.orcaHomeRoot !== null ? [homeDir, realHomeDir, config.paths.orcaHomeRoot] : [homeDir, realHomeDir];
  const tsStep = await runTailscaleCheckStep({ backendPort: config.port, runTailscaleCommand, extraHomeDirs, translator, skipTailscale: args.skipTailscale });
  const checks: readonly DiagnosticCheckItem[] = [hcCheck, aiCheck, shimCheck, configCheck, ...quotaChecks, serviceStep.check, statuslineCheck, tsStep.check, buildPairStep(args, translator)];
  const notices = [...serviceStep.notices, ...tsStep.notices];
  return {
    ok: checks.every((c) => c.status !== "fail"), mode: "setup", installRoot: installPaths.installRoot, checks,
    ...(serviceStep.sudoScriptPath !== undefined ? { sudoScriptPath: serviceStep.sudoScriptPath } : {}),
    ...(notices.length > 0 ? { notices } : {}),
  };
}

function formatSetupReportText(report: SetupCommandReport, translator: CliTranslator): string {
  const lines = report.checks.map((c) => {
    const tail = c.fix ?? c.hint ?? c.detail;
    return `[${c.status.toUpperCase()}] ${c.id}: ${c.summary}${tail !== undefined ? ` — ${tail}` : ""}`;
  });
  if (report.notices !== undefined) lines.push(...report.notices);
  if (report.sudoScriptPath !== undefined) lines.push(translator(CLI_DETAIL_I18N_KEYS.SETUP_SUDO_SCRIPT_LABEL, { path: report.sudoScriptPath }));
  return `${lines.join("\n")}\n`;
}

export interface ReleaseBuiltinContext {
  readonly args: readonly string[]; readonly globals: GlobalCliFlags; readonly contractVersion: string;
  readonly env: Readonly<Record<string, string | undefined>>; readonly homeDir: string; readonly realHomeDir: string;
  readonly adapter: ServicePlatformAdapter; readonly runTailscaleCommand: TailscaleCommandRunner;
  readonly translator: CliTranslator; readonly writeStdout: (text: string) => void; readonly writeStderr: (text: string) => void;
  readonly isInteractiveTty: boolean; readonly confirmPrompt: (message: string) => Promise<boolean>;
  readonly emitJsonStdout: (value: unknown) => void; readonly emitFailure: (failure: CliFailure) => CliExitCode;
  readonly resolveConfig: (overrides: { readonly orcaHomeOverride?: string; readonly portOverride?: string }) => Promise<ResolveCliConfigResult>;
}

async function handleRefreshStatuslineOnly(
  params: ReleaseBuiltinContext,
  fallbackPort: number,
  orcaHomeOverride: string | undefined,
  json: boolean,
): Promise<CliExitCode> {
  const optHome = orcaHomeOverride !== undefined ? { orcaHomeOverride } : {};
  const installPaths = resolveInstallPaths({ env: params.env, homeDir: params.homeDir, ...optHome });
  const runtimePaths = resolveRuntimePaths({ env: params.env, homeDir: params.homeDir, ...optHome });
  const svcCtxRes = await buildReleaseServiceOpContext({
    env: params.env, homeDir: params.homeDir, installRoot: installPaths.installRoot, ...optHome,
    fallbackPort, adapter: params.adapter, translator: params.translator,
  });
  const refreshed = await refreshClaudeStatuslineIfManaged({
    installPaths, runtimePaths, serviceStateDir: svcCtxRes.ok ? svcCtxRes.serviceStateDir : null,
    env: params.env, homeDir: params.homeDir, ...optHome,
  });
  if (json) params.emitJsonStdout({ ok: true, refreshed });
  return CLI_EXIT_CODES.OK;
}

export async function handleSetupBuiltin(params: ReleaseBuiltinContext): Promise<CliExitCode> {
  const parsed = parseSetupCommandArgs(params.args, params.translator);
  if (!parsed.ok) return params.emitFailure(parsed.failure);
  if (parsed.help || params.globals.help) {
    params.writeStdout(formatSetupHelp(params.contractVersion, params.translator));
    return CLI_EXIT_CODES.OK;
  }
  const orcaHomeOverride = parsed.data.orcaHomeOverride ?? params.globals.orcaHome;
  const resolved = await params.resolveConfig({
    ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}),
    ...(parsed.data.portOverride !== undefined ? { portOverride: parsed.data.portOverride } : {}),
  });
  if (!resolved.ok) return params.emitFailure(resolved.failure);
  if (parsed.data.refreshClaudeStatusline) {
    return handleRefreshStatuslineOnly(params, resolved.config.port, orcaHomeOverride, parsed.data.json);
  }
  const report = await executeSetupCommand({
    args: { ...parsed.data, ...(orcaHomeOverride !== undefined ? { orcaHomeOverride } : {}) },
    env: params.env, homeDir: params.homeDir, realHomeDir: params.realHomeDir, config: resolved.config,
    adapter: params.adapter, runTailscaleCommand: params.runTailscaleCommand,
    isInteractiveTty: params.isInteractiveTty, confirmPrompt: params.confirmPrompt, translator: params.translator,
  });
  if (parsed.data.json) params.emitJsonStdout(report);
  else params.writeStdout(formatSetupReportText(report, params.translator));
  return report.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR;
}
