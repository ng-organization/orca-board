import { existsSync, statSync } from "node:fs";
import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import type { DiagnosticCheckItem } from "@orca-board/contract";
import {
  CONFIG_FILE_NAME,
  MIN_HC_VERSION_TEXT,
  PINNED_GITLEAKS_VERSION,
  checkGitleaksVersionOutput,
  evaluateHcVersionOutput,
  installShimsFromSnapshot,
  patchConfigTomlPaths,
  resolveInstallPaths,
  resolvePrivateGitleaksConfigFile,
  type ConfigPathEntry,
  type GitLauncherFastPathPolicy,
} from "@orca-board/host-runtime";
import {
  GIT_AI_ENV_WHITELIST,
  GIT_FAST_PATH_REV_PARSE_FLAGS,
  GIT_GLOBAL_BOOLEAN_FLAGS,
  GIT_GLOBAL_EQUALS_FLAGS,
  GIT_GLOBAL_EXIT_FLAGS,
  GIT_GLOBAL_VALUE_FLAGS,
  GIT_GUARD_DENIED_ENV_KEYS,
} from "@orca-board/outbound-args";
import type { ResolvedCliConfig } from "../config/config.ts";
import { checkTailscaleSetup, toPublicTailscaleReport, type TailscaleCommandRunner } from "../pairing/tailscale.ts";
import { CLI_DETAIL_I18N_KEYS, type CliTranslator } from "../shared/messages.ts";
import { DEFAULT_SERVICE_READY_TIMEOUT_MS, executeServiceCommand } from "../system-service/service-command.ts";
import { parseLingerOutput } from "../system-service/service-parsers.ts";
import type { ServicePlatformAdapter } from "../system-service/service-platform.ts";

const AI_CANDIDATE_BINS: readonly string[] = ["agy", "claude", "codex"];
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

function isExpectedFsLookupError(err: unknown): boolean {
  if (!(err instanceof Error) || !("code" in err)) return false;
  return err.code === "ENOENT" || err.code === "ENOTDIR" || err.code === "EACCES";
}

export function findExecutableOnPath(name: string, pathText: string | undefined): string | null {
  if (pathText === undefined) return null;
  for (const rawDir of pathText.split(delimiter)) {
    const dir = rawDir.trim();
    if (dir.length === 0) continue;
    const candidate = join(dir, name);
    try {
      const info = statSync(candidate);
      if (info.isFile() && (info.mode & 0o111) !== 0) return candidate;
    } catch (err: unknown) {
      if (!isExpectedFsLookupError(err)) throw err;
    }
  }
  return null;
}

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
  return { id: "hc_version", status: "pass", summary: translator(CLI_DETAIL_I18N_KEYS.SETUP_HC_OK, { version: evalRes.version, minVersion: MIN_HC_VERSION_TEXT }), data: { version: evalRes.version } };
}

export function runAiProgramsCheckStep(
  env: Readonly<Record<string, string | undefined>>,
  translator: CliTranslator,
): DiagnosticCheckItem {
  const found = AI_CANDIDATE_BINS.filter((bin) => findExecutableOnPath(bin, env["PATH"]) !== null);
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
  return { id: "ai_programs", status: "pass", summary: translator(CLI_DETAIL_I18N_KEYS.SETUP_AI_OK, { count: found.length, names: found.join(", ") }), data: { found } };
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
  const snapshotSourceDir = join(currentDir, "app", "shims");
  if (!existsSync(join(snapshotSourceDir, "manifest.json"))) {
    return {
      id: "leak_guard_shims", status: "warn",
      summary: params.translator(CLI_DETAIL_I18N_KEYS.SETUP_SHIMS_SNAPSHOT_MISSING),
      hint: params.translator(CLI_DETAIL_I18N_KEYS.SETUP_SHIMS_SNAPSHOT_MISSING_HINT),
    };
  }
  const bundledGitleaks = join(currentDir, "bin", "gitleaks");
  const gitleaksSourcePath = existsSync(bundledGitleaks) ? bundledGitleaks : findExecutableOnPath("gitleaks", params.env["PATH"]);
  const installed = await installShimsFromSnapshot({
    snapshotSourceDir, gitleaksSourcePath, installRoot: installPaths.installRoot,
    binDir: installPaths.binDir, shimsDir: installPaths.shimsDir,
    privateConfigPath: resolvePrivateGitleaksConfigFile({ env: params.env, homeDir: params.homeDir }),
    fastPathPolicy: GIT_FAST_PATH_POLICY,
    ...(params.env["PATH"] !== undefined ? { envPath: params.env["PATH"] } : {}),
  });
  const glCheck = await probeInstalledGitleaks(params.adapter, installed.gitleaksPath, gitleaksSourcePath !== null);
  const data = { version: installed.version, digest: installed.digest, nodeBin: installed.nodeBinPath, gitleaksPath: installed.gitleaksPath, changed: installed.changed };
  if (!glCheck.ok) {
    const summary = glCheck.actual === null
      ? params.translator(CLI_DETAIL_I18N_KEYS.SETUP_SHIMS_GITLEAKS_MISSING, { version: installed.version, expected: PINNED_GITLEAKS_VERSION })
      : params.translator(CLI_DETAIL_I18N_KEYS.SETUP_SHIMS_GITLEAKS_MISMATCH, { version: installed.version, actual: glCheck.actual, expected: PINNED_GITLEAKS_VERSION });
    return { id: "leak_guard_shims", status: "warn", summary, data };
  }
  return { id: "leak_guard_shims", status: "pass", summary: params.translator(CLI_DETAIL_I18N_KEYS.SETUP_SHIMS_READY, { version: installed.version }), data };
}

export function runConfigPathsStep(params: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly configFile: string;
  readonly translator: CliTranslator;
}): DiagnosticCheckItem {
  const entries: ConfigPathEntry[] = [];
  const hcPath = findExecutableOnPath("hc", params.env["PATH"]);
  if (hcPath !== null) entries.push({ section: "herdr", key: "bin", value: hcPath });
  const tsPath = findExecutableOnPath("tailscale", params.env["PATH"]);
  if (tsPath !== null) entries.push({ section: "tailscale", key: "bin", value: tsPath });
  const patched = patchConfigTomlPaths(params.configFile, entries);
  const summary = patched.changed
    ? params.translator(CLI_DETAIL_I18N_KEYS.SETUP_CONFIG_UPDATED, { file: CONFIG_FILE_NAME, keys: patched.updatedKeys.join(", ") })
    : params.translator(CLI_DETAIL_I18N_KEYS.SETUP_CONFIG_UNCHANGED, { file: CONFIG_FILE_NAME });
  return { id: "config_paths", status: "pass", summary, data: { updatedKeys: patched.updatedKeys } };
}

async function writeSudoHelperScript(stateDir: string, user: string): Promise<string> {
  const scriptPath = join(stateDir, "setup-sudo-commands.sh");
  const content = [
    "#!/bin/sh",
    "# Generated by orca setup. Review these commands before running with sudo.",
    "set -eu",
    `sudo loginctl enable-linger ${user}`,
    `sudo tailscale set --operator=${user}`,
    "",
  ].join("\n");
  await mkdir(dirname(scriptPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${scriptPath}.tmp`;
  await writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  await chmod(tmpPath, 0o600);
  await rename(tmpPath, scriptPath);
  return scriptPath;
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
  const enableRes = await params.adapter.runCommand("loginctl", ["--no-ask-password", "enable-linger", enableTarget], LOGINCTL_TIMEOUT_MS);
  if (enableRes.exitCode === 0 && !enableRes.timedOut && enableRes.spawnErrorCode === null) return {};
  if (!SAFE_USERNAME_RE.test(enableTarget)) {
    return { notice: params.translator(CLI_DETAIL_I18N_KEYS.SETUP_SUDO_USERNAME_INVALID, { user: enableTarget }) };
  }
  const scriptPath = await writeSudoHelperScript(params.stateDir, enableTarget);
  return { sudoScriptPath: scriptPath, notice: params.translator(CLI_DETAIL_I18N_KEYS.SETUP_SUDO_SCRIPT_NOTICE, { path: scriptPath }) };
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
}): Promise<{ readonly check: DiagnosticCheckItem; readonly sudoScriptPath?: string; readonly notices: readonly string[] }> {
  if (params.skipService) {
    return { check: { id: "service", status: "not_applicable", summary: params.translator(CLI_DETAIL_I18N_KEYS.SETUP_SERVICE_SKIPPED) }, notices: [] };
  }
  const notices: string[] = [];
  let sudoScriptPath: string | undefined;
  if (params.adapter.platform === "darwin") {
    notices.push(params.translator(CLI_DETAIL_I18N_KEYS.SETUP_MACOS_BACKGROUND_NOTICE));
  } else if (params.adapter.platform === "linux") {
    const linger = await ensureLinuxLinger({ adapter: params.adapter, env: params.env, stateDir: params.config.paths.stateDir, translator: params.translator });
    sudoScriptPath = linger.sudoScriptPath;
    if (linger.notice !== undefined) notices.push(linger.notice);
  }
  const serviceRes = await executeServiceCommand({
    action: "install", env: params.env, homeDir: params.homeDir, config: params.config,
    ...(params.orcaHomeOverride !== undefined ? { orcaHomeOverride: params.orcaHomeOverride } : {}),
    ...(params.portOverride !== undefined ? { portOverride: params.portOverride } : {}),
    timeoutMs: params.timeoutMs ?? DEFAULT_SERVICE_READY_TIMEOUT_MS, adapter: params.adapter, translator: params.translator,
  });
  if (!serviceRes.ok) {
    return {
      check: { id: "service", status: "warn", summary: params.translator(CLI_DETAIL_I18N_KEYS.SETUP_SERVICE_FAILED), detail: serviceRes.failure.envelope.error.detail ?? serviceRes.failure.envelope.error.message },
      ...(sudoScriptPath !== undefined ? { sudoScriptPath } : {}), notices,
    };
  }
  return {
    check: {
      id: "service", status: sudoScriptPath !== undefined ? "warn" : "pass",
      summary: params.translator(sudoScriptPath !== undefined ? CLI_DETAIL_I18N_KEYS.SETUP_SERVICE_READY_WITH_SUDO : CLI_DETAIL_I18N_KEYS.SETUP_SERVICE_READY),
      ...(sudoScriptPath !== undefined ? { hint: params.translator(CLI_DETAIL_I18N_KEYS.SETUP_SERVICE_READY_WITH_SUDO_HINT, { path: sudoScriptPath }) } : {}),
      data: { manager: serviceRes.data.manager, serviceFile: serviceRes.data.serviceFile, ...(sudoScriptPath !== undefined ? { sudoScriptPath } : {}) },
    },
    ...(sudoScriptPath !== undefined ? { sudoScriptPath } : {}), notices,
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
    return { check: { id: "tailscale", status: "not_applicable", summary: params.translator(CLI_DETAIL_I18N_KEYS.SETUP_TAILSCALE_SKIPPED) }, notices: [] };
  }
  const ctNotice = params.translator(CLI_DETAIL_I18N_KEYS.SETUP_TAILSCALE_CT_NOTICE);
  const report = toPublicTailscaleReport(await checkTailscaleSetup({
    backendPort: params.backendPort, runCommand: params.runTailscaleCommand, extraHomeDirs: params.extraHomeDirs, translator: params.translator,
  }));
  return {
    check: {
      id: "tailscale", status: report.ready ? "pass" : "warn",
      summary: params.translator(report.ready ? CLI_DETAIL_I18N_KEYS.SETUP_TAILSCALE_READY : CLI_DETAIL_I18N_KEYS.SETUP_TAILSCALE_NOT_READY),
      hint: ctNotice, data: { checks: report.checks, suggestedCommands: report.suggestedCommands },
    },
    notices: [ctNotice],
  };
}
