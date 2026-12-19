import { existsSync, statSync } from "node:fs";
import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import type { DiagnosticCheckItem } from "@orca-board/contract";
import {
  CONFIG_FILE_NAME,
  MIN_HC_VERSION_TEXT,
  evaluateHcVersionOutput,
  installShimsFromSnapshot,
  patchConfigTomlPaths,
  resolveInstallPaths,
  resolvePrivateGitleaksConfigFile,
  type ConfigPathEntry,
} from "@orca-board/host-runtime";
import type { ResolvedCliConfig } from "../config/config.ts";
import { checkTailscaleSetup, toPublicTailscaleReport, type TailscaleCommandRunner } from "../pairing/tailscale.ts";
import { CLI_DETAIL_I18N_KEYS, type CliTranslator } from "../shared/messages.ts";
import { DEFAULT_SERVICE_READY_TIMEOUT_MS, executeServiceCommand } from "../system-service/service-command.ts";
import { parseLingerOutput } from "../system-service/service-parsers.ts";
import type { ServicePlatformAdapter } from "../system-service/service-platform.ts";

const AI_CANDIDATE_BINS: readonly string[] = ["agy", "claude", "codex"];
const LOGINCTL_TIMEOUT_MS = 3_000;
const HC_PROBE_TIMEOUT_MS = 3_000;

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
): Promise<DiagnosticCheckItem> {
  const hcBin = findExecutableOnPath("hc", env["PATH"]) ?? "hc";
  const res = await adapter.runCommand(hcBin, ["--version"], HC_PROBE_TIMEOUT_MS);
  if (res.spawnErrorCode !== null || res.exitCode !== 0) {
    return {
      id: "hc_version", status: "fail",
      summary: `herdr-core (hc) is missing or unavailable (requires >= ${MIN_HC_VERSION_TEXT})`,
      fix: `Install or upgrade herdr-core to >= ${MIN_HC_VERSION_TEXT} (e.g. run \`hc machine update\` or follow the official herdr-core install guide).`,
    };
  }
  const evalRes = evaluateHcVersionOutput(res.stdout);
  if (!evalRes.ok) {
    const seen = evalRes.version ?? res.stdout.trim();
    return {
      id: "hc_version", status: "fail",
      summary: `herdr-core ${seen} is older than required ${MIN_HC_VERSION_TEXT}`,
      fix: `Upgrade herdr-core to >= ${MIN_HC_VERSION_TEXT} (e.g. run \`hc machine update\`).`,
    };
  }
  return { id: "hc_version", status: "pass", summary: `herdr-core ${evalRes.version} >= ${MIN_HC_VERSION_TEXT}`, data: { version: evalRes.version } };
}

export function runAiProgramsCheckStep(env: Readonly<Record<string, string | undefined>>): DiagnosticCheckItem {
  const found = AI_CANDIDATE_BINS.filter((bin) => findExecutableOnPath(bin, env["PATH"]) !== null);
  if (found.length === 0) {
    return {
      id: "ai_programs", status: "fail",
      summary: "No supported AI CLI command found on PATH",
      hint: `Install at least one AI CLI (${AI_CANDIDATE_BINS.join(", ")}) and make sure it is on PATH.`,
      data: { found },
    };
  }
  if (found.length === 1) {
    const only = found[0] ?? "";
    return {
      id: "ai_programs", status: "warn",
      summary: `Found 1 AI CLI command: ${only}`,
      hint: `Only ${only} was detected. Adding a second AI CLI enables cross-model review and fallback.`,
      data: { found },
    };
  }
  return { id: "ai_programs", status: "pass", summary: `Found ${String(found.length)} AI CLI commands: ${found.join(", ")}`, data: { found } };
}

export async function runInstallShimsStep(params: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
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
      summary: "Bundled leak-guard shim snapshot was not found under current/app/shims/",
      hint: "Install from a release package or verify the version directory layout.",
    };
  }
  const bundledGitleaks = join(currentDir, "bin", "gitleaks");
  const gitleaksSourcePath = existsSync(bundledGitleaks) ? bundledGitleaks : findExecutableOnPath("gitleaks", params.env["PATH"]);
  const privateConfigPath = resolvePrivateGitleaksConfigFile({ env: params.env, homeDir: params.homeDir });
  const installed = await installShimsFromSnapshot({
    snapshotSourceDir, gitleaksSourcePath, installRoot: installPaths.installRoot,
    binDir: installPaths.binDir, shimsDir: installPaths.shimsDir, privateConfigPath,
    ...(params.env["PATH"] !== undefined ? { envPath: params.env["PATH"] } : {}),
  });
  return {
    id: "leak_guard_shims", status: "pass",
    summary: `Leak-guard shims ready (version ${installed.version})`,
    data: { version: installed.version, digest: installed.digest, nodeBin: installed.nodeBinPath, gitleaksPath: installed.gitleaksPath, changed: installed.changed },
  };
}

export function runConfigPathsStep(params: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly configFile: string;
}): DiagnosticCheckItem {
  const entries: ConfigPathEntry[] = [];
  const hcPath = findExecutableOnPath("hc", params.env["PATH"]);
  if (hcPath !== null) entries.push({ section: "herdr", key: "bin", value: hcPath });
  const tsPath = findExecutableOnPath("tailscale", params.env["PATH"]);
  if (tsPath !== null) entries.push({ section: "tailscale", key: "bin", value: tsPath });
  const patched = patchConfigTomlPaths(params.configFile, entries);
  return {
    id: "config_paths", status: "pass",
    summary: patched.changed
      ? `Updated stable command paths in ${CONFIG_FILE_NAME}: ${patched.updatedKeys.join(", ")}`
      : `${CONFIG_FILE_NAME} command paths are already configured`,
    data: { updatedKeys: patched.updatedKeys },
  };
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
  const scriptUser = enableTarget.length > 0 ? enableTarget : "$USER";
  const scriptPath = await writeSudoHelperScript(params.stateDir, scriptUser);
  return { sudoScriptPath: scriptPath, notice: params.translator(CLI_DETAIL_I18N_KEYS.SETUP_SUDO_SCRIPT_NOTICE, { path: scriptPath }) };
}

async function preparePlatformServiceNotice(params: {
  readonly adapter: ServicePlatformAdapter;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stateDir: string;
  readonly translator: CliTranslator;
}): Promise<{ readonly sudoScriptPath?: string; readonly notices: readonly string[] }> {
  if (params.adapter.platform === "darwin") {
    return { notices: [params.translator(CLI_DETAIL_I18N_KEYS.SETUP_MACOS_BACKGROUND_NOTICE)] };
  }
  if (params.adapter.platform === "linux") {
    const linger = await ensureLinuxLinger(params);
    return {
      ...(linger.sudoScriptPath !== undefined ? { sudoScriptPath: linger.sudoScriptPath } : {}),
      notices: linger.notice !== undefined ? [linger.notice] : [],
    };
  }
  return { notices: [] };
}

function buildServiceResultCheck(
  serviceRes: Awaited<ReturnType<typeof executeServiceCommand>>,
  sudoScriptPath: string | undefined,
): DiagnosticCheckItem {
  if (!serviceRes.ok) {
    return {
      id: "service", status: "warn",
      summary: "Background service could not be installed automatically",
      detail: serviceRes.failure.envelope.error.detail ?? serviceRes.failure.envelope.error.message,
    };
  }
  const hasSudo = sudoScriptPath !== undefined;
  return {
    id: "service", status: hasSudo ? "warn" : "pass",
    summary: hasSudo ? "Background service installed; run sudo script to enable linger" : "Background service installed and ready",
    ...(hasSudo ? { hint: `Review and run ${sudoScriptPath}` } : {}),
    data: { manager: serviceRes.data.manager, serviceFile: serviceRes.data.serviceFile, ...(hasSudo ? { sudoScriptPath } : {}) },
  };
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
    return { check: { id: "service", status: "not_applicable", summary: "Background service step skipped" }, notices: [] };
  }
  const prep = await preparePlatformServiceNotice({
    adapter: params.adapter, env: params.env, stateDir: params.config.paths.stateDir, translator: params.translator,
  });
  const serviceRes = await executeServiceCommand({
    action: "install", env: params.env, homeDir: params.homeDir, config: params.config,
    ...(params.orcaHomeOverride !== undefined ? { orcaHomeOverride: params.orcaHomeOverride } : {}),
    ...(params.portOverride !== undefined ? { portOverride: params.portOverride } : {}),
    timeoutMs: params.timeoutMs ?? DEFAULT_SERVICE_READY_TIMEOUT_MS, adapter: params.adapter, translator: params.translator,
  });
  return {
    check: buildServiceResultCheck(serviceRes, prep.sudoScriptPath),
    ...(prep.sudoScriptPath !== undefined ? { sudoScriptPath: prep.sudoScriptPath } : {}),
    notices: prep.notices,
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
    return { check: { id: "tailscale", status: "not_applicable", summary: "Tailscale check skipped" }, notices: [] };
  }
  const ctNotice = params.translator(CLI_DETAIL_I18N_KEYS.SETUP_TAILSCALE_CT_NOTICE);
  const report = toPublicTailscaleReport(await checkTailscaleSetup({
    backendPort: params.backendPort, runCommand: params.runTailscaleCommand, extraHomeDirs: params.extraHomeDirs, translator: params.translator,
  }));
  return {
    check: {
      id: "tailscale", status: report.ready ? "pass" : "warn",
      summary: report.ready ? "Tailscale HTTPS and serve are configured" : "Tailscale is not fully configured (read-only check; no changes made)",
      hint: ctNotice, data: { checks: report.checks, suggestedCommands: report.suggestedCommands },
    },
    notices: [ctNotice],
  };
}
