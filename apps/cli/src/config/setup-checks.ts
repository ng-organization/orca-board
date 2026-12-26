import { existsSync } from "node:fs";
import { join } from "node:path";
import type { DiagnosticCheckItem } from "@orca-board/contract";
import {
  MIN_HC_VERSION_TEXT,
  PINNED_GITLEAKS_VERSION,
  ensureLinuxLingerOrScript,
  evaluateHcVersionOutput,
  installShimsForVersionDirectory,
  isNonRecoverableShimError,
  probeInstalledGitleaksVersion,
  resolveHcExecutablePath,
  resolveInstallPaths,
  writeSudoHelperScript,
  type GitLauncherFastPathPolicy,
  type ResolvedInstallPaths,
} from "@orca-board/host-runtime";
import {
  GIT_AI_ENV_WHITELIST, GIT_FAST_PATH_REV_PARSE_FLAGS, GIT_GLOBAL_BOOLEAN_FLAGS,
  GIT_GLOBAL_EQUALS_FLAGS, GIT_GLOBAL_EXIT_FLAGS, GIT_GLOBAL_VALUE_FLAGS,
  GIT_GUARD_DENIED_ENV_KEYS,
} from "@orca-board/outbound-args";
import type { ResolvedCliConfig } from "./config.ts";
import { checkTailscaleSetup, toPublicTailscaleReport, type TailscaleCommandRunner } from "../pairing/tailscale.ts";
import { CLI_DETAIL_I18N_KEYS, type CliTranslator } from "../shared/messages.ts";
import { DEFAULT_SERVICE_READY_TIMEOUT_MS, executeServiceCommand } from "../system-service/service-command.ts";
import { parseLingerOutput } from "../system-service/service-parsers.ts";
import type { ServicePlatformAdapter } from "../system-service/service-platform.ts";

const HC_PROBE_TIMEOUT_MS = 3_000;

const GIT_FAST_PATH_POLICY: GitLauncherFastPathPolicy = {
  deniedEnvKeys: GIT_GUARD_DENIED_ENV_KEYS,
  envWhitelist: GIT_AI_ENV_WHITELIST,
  globalValueFlags: GIT_GLOBAL_VALUE_FLAGS,
  globalExitFlags: GIT_GLOBAL_EXIT_FLAGS,
  globalBooleanFlags: GIT_GLOBAL_BOOLEAN_FLAGS,
  globalEqualsFlags: GIT_GLOBAL_EQUALS_FLAGS,
  revParseFlags: GIT_FAST_PATH_REV_PARSE_FLAGS,
};

export async function runHcCheckStep(
  adapter: ServicePlatformAdapter,
  env: Readonly<Record<string, string | undefined>>,
  translator: CliTranslator,
  options?: { readonly homeDir?: string; readonly configuredHcBin?: string },
): Promise<DiagnosticCheckItem> {
  const hcBin = resolveHcExecutablePath({
    configuredPath: options?.configuredHcBin,
    pathText: env["PATH"],
    env,
    homeDir: options?.homeDir,
    includeWellKnownDirs: true,
  });
  if (hcBin === null) {
    return {
      id: "hc_version", status: "fail",
      summary: translator(CLI_DETAIL_I18N_KEYS.SETUP_HC_MISSING, { minVersion: MIN_HC_VERSION_TEXT }),
      fix: translator(CLI_DETAIL_I18N_KEYS.SETUP_HC_FIX_MISSING, { minVersion: MIN_HC_VERSION_TEXT }),
    };
  }
  const res = await adapter.runCommand(hcBin, ["--version"], HC_PROBE_TIMEOUT_MS);
  if (res.spawnErrorCode !== null || res.exitCode !== 0) {
    return {
      id: "hc_version", status: "fail",
      summary: translator(CLI_DETAIL_I18N_KEYS.SETUP_HC_MISSING, { minVersion: MIN_HC_VERSION_TEXT }),
      fix: translator(CLI_DETAIL_I18N_KEYS.SETUP_HC_FIX_MISSING, { minVersion: MIN_HC_VERSION_TEXT }),
    };
  }
  const evalRes = evaluateHcVersionOutput(res.stdout);
  if (!evalRes.ok) {
    const version = evalRes.version ?? res.stdout.trim();
    return {
      id: "hc_version", status: "fail",
      summary: translator(CLI_DETAIL_I18N_KEYS.SETUP_HC_TOO_OLD, { version, minVersion: MIN_HC_VERSION_TEXT }),
      fix: translator(CLI_DETAIL_I18N_KEYS.SETUP_HC_FIX_OLD, { minVersion: MIN_HC_VERSION_TEXT }),
    };
  }
  const summary = translator(CLI_DETAIL_I18N_KEYS.SETUP_HC_OK, {
    version: evalRes.version, minVersion: MIN_HC_VERSION_TEXT,
  });
  return { id: "hc_version", status: "pass", summary, data: { version: evalRes.version } };
}

interface InvokeShimsParams {
  readonly versionDir: string;
  readonly installPaths: ResolvedInstallPaths;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly adapter: ServicePlatformAdapter;
}

export async function refreshShimsFromVersionDir(
  params: InvokeShimsParams & {
    readonly translator: CliTranslator;
    readonly writeStderr: (text: string) => void;
  },
): Promise<{ readonly changed: boolean; readonly warnings: readonly string[] }> {
  if (!existsSync(join(params.versionDir, "app", "shims", "manifest.json"))) {
    return { changed: false, warnings: [] };
  }
  try {
    const { installed } = await installShimsForVersionDirectory({
      versionDir: params.versionDir,
      installPaths: params.installPaths,
      env: params.env,
      homeDir: params.homeDir,
      fastPathPolicy: GIT_FAST_PATH_POLICY,
      runCommand: (bin, args, timeoutMs) => params.adapter.runCommand(bin, args, timeoutMs),
    });
    return { changed: installed.changed, warnings: [] };
  } catch (err: unknown) {
    if (isNonRecoverableShimError(err) || !(err instanceof Error)) throw err;
    const msg = params.translator(CLI_DETAIL_I18N_KEYS.UPGRADE_SHIM_REFRESH_WARN, {
      detail: err.message,
    });
    params.writeStderr(`${msg}\n`);
    return { changed: false, warnings: [msg] };
  }
}

export async function runInstallShimsStep(params: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly adapter: ServicePlatformAdapter;
  readonly translator: CliTranslator;
  readonly orcaHomeOverride?: string;
}): Promise<DiagnosticCheckItem> {
  const installPaths = resolveInstallPaths({
    env: params.env, homeDir: params.homeDir,
    ...(params.orcaHomeOverride !== undefined ? { orcaHomeOverride: params.orcaHomeOverride } : {}),
  });
  const currentDir = join(installPaths.installRoot, "current");
  if (!existsSync(join(currentDir, "app", "shims", "manifest.json"))) {
    return {
      id: "leak_guard_shims", status: "warn",
      summary: params.translator(CLI_DETAIL_I18N_KEYS.SETUP_SHIMS_SNAPSHOT_MISSING),
      hint: params.translator(CLI_DETAIL_I18N_KEYS.SETUP_SHIMS_SNAPSHOT_MISSING_HINT),
    };
  }
  const { gitleaksSourcePath, installed } = await installShimsForVersionDirectory({
    versionDir: currentDir,
    installPaths,
    env: params.env,
    homeDir: params.homeDir,
    fastPathPolicy: GIT_FAST_PATH_POLICY,
    runCommand: (bin, args, timeoutMs) => params.adapter.runCommand(bin, args, timeoutMs),
  });
  const glCheck = await probeInstalledGitleaksVersion(
    (bin, args, timeoutMs) => params.adapter.runCommand(bin, args, timeoutMs),
    installed.gitleaksPath,
    gitleaksSourcePath !== null,
  );
  const data = {
    version: installed.version, digest: installed.digest,
    nodeBin: installed.nodeBinPath, gitleaksPath: installed.gitleaksPath, changed: installed.changed,
  };
  if (!glCheck.ok) {
    const summary = glCheck.actual === null
      ? params.translator(CLI_DETAIL_I18N_KEYS.SETUP_SHIMS_GITLEAKS_MISSING, {
          version: installed.version, expected: PINNED_GITLEAKS_VERSION,
        })
      : params.translator(CLI_DETAIL_I18N_KEYS.SETUP_SHIMS_GITLEAKS_MISMATCH, {
          version: installed.version, actual: glCheck.actual, expected: PINNED_GITLEAKS_VERSION,
        });
    return { id: "leak_guard_shims", status: "warn", summary, data };
  }
  const summary = params.translator(CLI_DETAIL_I18N_KEYS.SETUP_SHIMS_READY, { version: installed.version });
  return { id: "leak_guard_shims", status: "pass", summary, data };
}

async function resolveLinuxLingerNotice(
  adapter: ServicePlatformAdapter,
  env: Readonly<Record<string, string | undefined>>,
  stateDir: string,
  translator: CliTranslator,
): Promise<{ readonly sudoScriptPath?: string; readonly notice?: string }> {
  const outcome = await ensureLinuxLingerOrScript({
    uid: adapter.getUid(), env, stateDir, parseLinger: parseLingerOutput, writeScript: writeSudoHelperScript,
    runCommand: (bin, args, timeoutMs) => adapter.runCommand(bin, args, timeoutMs),
  });
  if (outcome.kind === "ok") return {};
  if (outcome.kind === "invalid_user") {
    return { notice: translator(CLI_DETAIL_I18N_KEYS.SETUP_SUDO_USERNAME_INVALID, { user: outcome.target }) };
  }
  const notice = translator(CLI_DETAIL_I18N_KEYS.SETUP_SUDO_SCRIPT_NOTICE, { path: outcome.scriptPath });
  return { sudoScriptPath: outcome.scriptPath, notice };
}

export interface RunServiceStepOutcome {
  readonly check: DiagnosticCheckItem;
  readonly sudoScriptPath?: string;
  readonly notices: readonly string[];
}

function formatServiceStepOutcome(
  serviceRes: Awaited<ReturnType<typeof executeServiceCommand>>,
  sudoScriptPath: string | undefined,
  notices: readonly string[],
  translator: CliTranslator,
): RunServiceStepOutcome {
  const sudoOpt = sudoScriptPath !== undefined ? { sudoScriptPath } : {};
  if (!serviceRes.ok) {
    const detail =
      serviceRes.failure.envelope.error.detail ?? serviceRes.failure.envelope.error.message;
    const summary = translator(CLI_DETAIL_I18N_KEYS.SETUP_SERVICE_FAILED);
    return { check: { id: "service", status: "warn", summary, detail }, ...sudoOpt, notices };
  }
  const hasSudo = sudoScriptPath !== undefined;
  const sumKey = hasSudo
    ? CLI_DETAIL_I18N_KEYS.SETUP_SERVICE_READY_WITH_SUDO
    : CLI_DETAIL_I18N_KEYS.SETUP_SERVICE_READY;
  const hintKey = CLI_DETAIL_I18N_KEYS.SETUP_SERVICE_READY_WITH_SUDO_HINT;
  const hint = hasSudo ? { hint: translator(hintKey, { path: sudoScriptPath }) } : {};
  const data = {
    manager: serviceRes.data.manager,
    serviceFile: serviceRes.data.serviceFile,
    ...sudoOpt,
  };
  const check: DiagnosticCheckItem = {
    id: "service",
    status: hasSudo ? "warn" : "pass",
    summary: translator(sumKey),
    ...hint,
    data,
  };
  return { check, ...sudoOpt, notices };
}

export async function runServiceStep(params: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly config: ResolvedCliConfig;
  readonly adapter: ServicePlatformAdapter;
  readonly translator: CliTranslator;
  readonly orcaHomeOverride?: string;
  readonly portOverride?: string;
  readonly timeoutMs?: number;
  readonly skipService: boolean;
}): Promise<RunServiceStepOutcome> {
  if (params.skipService) {
    const summary = params.translator(CLI_DETAIL_I18N_KEYS.SETUP_SERVICE_SKIPPED);
    return { check: { id: "service", status: "not_applicable", summary }, notices: [] };
  }
  const notices: string[] = [];
  let sudoScriptPath: string | undefined;
  if (params.adapter.platform === "darwin") {
    notices.push(params.translator(CLI_DETAIL_I18N_KEYS.SETUP_MACOS_BACKGROUND_NOTICE));
  } else if (params.adapter.platform === "linux") {
    const linger = await resolveLinuxLingerNotice(
      params.adapter,
      params.env,
      params.config.paths.stateDir,
      params.translator,
    );
    sudoScriptPath = linger.sudoScriptPath;
    if (linger.notice !== undefined) notices.push(linger.notice);
  }
  const serviceRes = await executeServiceCommand({
    action: "install",
    env: params.env,
    homeDir: params.homeDir,
    config: params.config,
    ...(params.orcaHomeOverride !== undefined ? { orcaHomeOverride: params.orcaHomeOverride } : {}),
    ...(params.portOverride !== undefined ? { portOverride: params.portOverride } : {}),
    timeoutMs: params.timeoutMs ?? DEFAULT_SERVICE_READY_TIMEOUT_MS,
    adapter: params.adapter,
    translator: params.translator,
  });
  return formatServiceStepOutcome(serviceRes, sudoScriptPath, notices, params.translator);
}

export async function runTailscaleCheckStep(params: {
  readonly backendPort: number;
  readonly runTailscaleCommand: TailscaleCommandRunner;
  readonly extraHomeDirs: readonly string[];
  readonly translator: CliTranslator;
  readonly skipTailscale: boolean;
}): Promise<{ readonly check: DiagnosticCheckItem; readonly notices: readonly string[] }> {
  if (params.skipTailscale) {
    const summary = params.translator(CLI_DETAIL_I18N_KEYS.SETUP_TAILSCALE_SKIPPED);
    return { check: { id: "tailscale", status: "not_applicable", summary }, notices: [] };
  }
  const ctNotice = params.translator(CLI_DETAIL_I18N_KEYS.SETUP_TAILSCALE_CT_NOTICE);
  const report = toPublicTailscaleReport(await checkTailscaleSetup({
    backendPort: params.backendPort, runCommand: params.runTailscaleCommand,
    extraHomeDirs: params.extraHomeDirs, translator: params.translator,
  }));
  const sumKey = report.ready
    ? CLI_DETAIL_I18N_KEYS.SETUP_TAILSCALE_READY
    : CLI_DETAIL_I18N_KEYS.SETUP_TAILSCALE_NOT_READY;
  return {
    check: {
      id: "tailscale", status: report.ready ? "pass" : "warn",
      summary: params.translator(sumKey), hint: ctNotice,
      data: { checks: report.checks, suggestedCommands: report.suggestedCommands },
    },
    notices: [ctNotice],
  };
}

export async function collectPostUpgradeTailscaleIssues(params: {
  readonly port: number;
  readonly orcaHomeRoot: string | null;
  readonly homeDir: string;
  readonly realHomeDir: string;
  readonly runTailscaleCommand: TailscaleCommandRunner;
  readonly translator: CliTranslator;
}): Promise<string | null> {
  const extraHomes = params.orcaHomeRoot !== null
    ? [params.homeDir, params.realHomeDir, params.orcaHomeRoot]
    : [params.homeDir, params.realHomeDir];
  const tsReport = toPublicTailscaleReport(await checkTailscaleSetup({
    backendPort: params.port, runCommand: params.runTailscaleCommand,
    extraHomeDirs: extraHomes, translator: params.translator,
  }));
  if (tsReport.ready || tsReport.issues.length === 0) return null;
  const { redactSensitiveDetail } = await import("../pairing/tailscale-schemas.ts");
  const detail = tsReport.issues
    .map((i) => redactSensitiveDetail(i.message, { extraHomeDirs: extraHomes }))
    .join("; ");
  return params.translator(CLI_DETAIL_I18N_KEYS.UPGRADE_TAILSCALE_RECHECK_WARN, { detail });
}
