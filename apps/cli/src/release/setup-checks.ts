import { existsSync } from "node:fs";
import { join } from "node:path";
import type { DiagnosticCheckItem } from "@orca-board/contract";
import {
  MIN_HC_VERSION_TEXT, OwnerCopyCollisionError, PINNED_GITLEAKS_VERSION,
  checkGitleaksVersionOutput, evaluateHcVersionOutput, findExecutableOnPath,
  installShimsFromSnapshot, resolveInstallPaths, resolvePrivateGitleaksConfigFile,
  writeSudoHelperScript, type GitLauncherFastPathPolicy, type ResolvedInstallPaths,
} from "@orca-board/host-runtime";
import {
  GIT_AI_ENV_WHITELIST, GIT_FAST_PATH_REV_PARSE_FLAGS, GIT_GLOBAL_BOOLEAN_FLAGS,
  GIT_GLOBAL_EQUALS_FLAGS, GIT_GLOBAL_EXIT_FLAGS, GIT_GLOBAL_VALUE_FLAGS,
  GIT_GUARD_DENIED_ENV_KEYS,
} from "@orca-board/outbound-args";
import type { ResolvedCliConfig } from "../config/config.ts";
import { checkTailscaleSetup, toPublicTailscaleReport, type TailscaleCommandRunner } from "../pairing/tailscale.ts";
import { CLI_DETAIL_I18N_KEYS, type CliTranslator } from "../shared/messages.ts";
import { DEFAULT_SERVICE_READY_TIMEOUT_MS, executeServiceCommand } from "../system-service/service-command.ts";
import { parseLingerOutput } from "../system-service/service-parsers.ts";
import type { ServicePlatformAdapter } from "../system-service/service-platform.ts";

export { findExecutableOnPath };

const LOGINCTL_TIMEOUT_MS = 3_000;
const HC_PROBE_TIMEOUT_MS = 3_000;
const SAFE_USERNAME_RE = /^[a-zA-Z0-9._-]+$/u;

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
): Promise<DiagnosticCheckItem> {
  const hcBin = findExecutableOnPath("hc", env["PATH"]) ?? "hc";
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

async function invokeInstallShimsForVersionDir(params: InvokeShimsParams): Promise<{
  readonly gitleaksSourcePath: string | null;
  readonly installed: Awaited<ReturnType<typeof installShimsFromSnapshot>>;
}> {
  const bundledGl = join(params.versionDir, "bin", "gitleaks");
  const gitleaksSourcePath = existsSync(bundledGl)
    ? bundledGl
    : findExecutableOnPath("gitleaks", params.env["PATH"]);
  const installed = await installShimsFromSnapshot({
    snapshotSourceDir: join(params.versionDir, "app", "shims"),
    gitleaksSourcePath,
    installRoot: params.installPaths.installRoot,
    binDir: params.installPaths.binDir,
    shimsDir: params.installPaths.shimsDir,
    privateConfigPath: resolvePrivateGitleaksConfigFile({ env: params.env, homeDir: params.homeDir }),
    fastPathPolicy: GIT_FAST_PATH_POLICY,
    nodeSourcePath: join(params.versionDir, "bin", "node"),
    probeNodeVersion: async (nodePath) => {
      const out = await params.adapter.runCommand(nodePath, ["--version"], HC_PROBE_TIMEOUT_MS);
      return out.spawnErrorCode === null && !out.timedOut && out.exitCode === 0 ? out.stdout.trim() : null;
    },
    ...(params.env["PATH"] !== undefined ? { envPath: params.env["PATH"] } : {}),
  });
  return { gitleaksSourcePath, installed };
}

function isNonRecoverableShimError(err: unknown): boolean {
  return (
    err instanceof OwnerCopyCollisionError ||
    err instanceof TypeError ||
    err instanceof ReferenceError ||
    err instanceof RangeError ||
    !(err instanceof Error)
  );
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
    const { installed } = await invokeInstallShimsForVersionDir(params);
    return { changed: installed.changed, warnings: [] };
  } catch (err: unknown) {
    if (isNonRecoverableShimError(err) || !(err instanceof Error)) throw err;
    const msg = params.translator(CLI_DETAIL_I18N_KEYS.UPGRADE_SHIM_REFRESH_WARN, { detail: err.message });
    params.writeStderr(`${msg}\n`);
    return { changed: false, warnings: [msg] };
  }
}

async function probeInstalledGitleaks(
  adapter: ServicePlatformAdapter,
  gitleaksPath: string,
  sourcePresent: boolean,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly actual: string | null }> {
  if (!sourcePresent && !existsSync(gitleaksPath)) return { ok: false, actual: null };
  const res = await adapter.runCommand(gitleaksPath, ["version"], HC_PROBE_TIMEOUT_MS);
  if (res.spawnErrorCode !== null || res.exitCode !== 0) return { ok: false, actual: null };
  const checked = checkGitleaksVersionOutput(res.stdout, PINNED_GITLEAKS_VERSION);
  return checked.ok ? { ok: true } : { ok: false, actual: checked.actual };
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
  const { gitleaksSourcePath, installed } = await invokeInstallShimsForVersionDir({
    versionDir: currentDir, installPaths, env: params.env, homeDir: params.homeDir, adapter: params.adapter,
  });
  const glCheck = await probeInstalledGitleaks(params.adapter, installed.gitleaksPath, gitleaksSourcePath !== null);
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

async function ensureLinuxLinger(params: {
  readonly adapter: ServicePlatformAdapter;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stateDir: string;
  readonly translator: CliTranslator;
}): Promise<{ readonly sudoScriptPath?: string; readonly notice?: string }> {
  const uid = params.adapter.getUid();
  const user = (params.env["USER"] ?? params.env["LOGNAME"] ?? (uid !== null ? String(uid) : "")).trim();
  const showArgs = uid !== null ? ["show-user", String(uid), "-p", "Linger"] : ["show-user", "-p", "Linger"];
  const showRes = await params.adapter.runCommand("loginctl", showArgs, LOGINCTL_TIMEOUT_MS);
  if (showRes.exitCode === 0 && parseLingerOutput(showRes.stdout) === true) return {};
  const enableTarget = user.length > 0 ? user : String(uid ?? "");
  const enableArgs = ["--no-ask-password", "enable-linger", enableTarget];
  const enableRes = await params.adapter.runCommand("loginctl", enableArgs, LOGINCTL_TIMEOUT_MS);
  if (enableRes.exitCode === 0 && !enableRes.timedOut && enableRes.spawnErrorCode === null) return {};
  if (!SAFE_USERNAME_RE.test(enableTarget)) {
    return { notice: params.translator(CLI_DETAIL_I18N_KEYS.SETUP_SUDO_USERNAME_INVALID, { user: enableTarget }) };
  }
  const scriptPath = await writeSudoHelperScript(params.stateDir, enableTarget);
  const notice = params.translator(CLI_DETAIL_I18N_KEYS.SETUP_SUDO_SCRIPT_NOTICE, { path: scriptPath });
  return { sudoScriptPath: scriptPath, notice };
}

export interface RunServiceStepOutcome {
  readonly check: DiagnosticCheckItem;
  readonly sudoScriptPath?: string;
  readonly notices: readonly string[];
}

export async function runServiceStep(params: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string; readonly config: ResolvedCliConfig;
  readonly adapter: ServicePlatformAdapter; readonly translator: CliTranslator;
  readonly orcaHomeOverride?: string; readonly portOverride?: string;
  readonly timeoutMs?: number; readonly skipService: boolean;
}): Promise<RunServiceStepOutcome> {
  if (params.skipService) {
    return { check: { id: "service", status: "not_applicable", summary: params.translator(CLI_DETAIL_I18N_KEYS.SETUP_SERVICE_SKIPPED) }, notices: [] };
  }
  const notices: string[] = [];
  let sudoScriptPath: string | undefined;
  if (params.adapter.platform === "darwin") {
    notices.push(params.translator(CLI_DETAIL_I18N_KEYS.SETUP_MACOS_BACKGROUND_NOTICE));
  } else if (params.adapter.platform === "linux") {
    const linger = await ensureLinuxLinger({
      adapter: params.adapter, env: params.env, stateDir: params.config.paths.stateDir, translator: params.translator,
    });
    sudoScriptPath = linger.sudoScriptPath;
    if (linger.notice !== undefined) notices.push(linger.notice);
  }
  const serviceRes = await executeServiceCommand({
    action: "install", env: params.env, homeDir: params.homeDir, config: params.config,
    ...(params.orcaHomeOverride !== undefined ? { orcaHomeOverride: params.orcaHomeOverride } : {}),
    ...(params.portOverride !== undefined ? { portOverride: params.portOverride } : {}),
    timeoutMs: params.timeoutMs ?? DEFAULT_SERVICE_READY_TIMEOUT_MS,
    adapter: params.adapter, translator: params.translator,
  });
  const sudoOpt = sudoScriptPath !== undefined ? { sudoScriptPath } : {};
  if (!serviceRes.ok) {
    const detail = serviceRes.failure.envelope.error.detail ?? serviceRes.failure.envelope.error.message;
    return { check: { id: "service", status: "warn", summary: params.translator(CLI_DETAIL_I18N_KEYS.SETUP_SERVICE_FAILED), detail }, ...sudoOpt, notices };
  }
  const sumKey = sudoScriptPath !== undefined ? CLI_DETAIL_I18N_KEYS.SETUP_SERVICE_READY_WITH_SUDO : CLI_DETAIL_I18N_KEYS.SETUP_SERVICE_READY;
  return {
    check: {
      id: "service", status: sudoScriptPath !== undefined ? "warn" : "pass",
      summary: params.translator(sumKey),
      ...(sudoScriptPath !== undefined ? { hint: params.translator(CLI_DETAIL_I18N_KEYS.SETUP_SERVICE_READY_WITH_SUDO_HINT, { path: sudoScriptPath }) } : {}),
      data: { manager: serviceRes.data.manager, serviceFile: serviceRes.data.serviceFile, ...sudoOpt },
    },
    ...sudoOpt, notices,
  };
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
