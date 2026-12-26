import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  DEFAULT_DARWIN_LABEL, DEFAULT_SERVICE_NAME,
  ORCA_BOARD_DIST_DIR_ENV, ORCA_DATA_DIR_ENV, ORCA_HC_BIN_ENV, ORCA_HOME_ENV, ORCA_LOG_DIR_ENV, ORCA_PORT_ENV, ORCA_STATE_DIR_ENV, ORCA_TAILSCALE_APP_BIN_ENV, ORCA_TAILSCALE_BIN_ENV,
  XDG_CONFIG_HOME_ENV, XDG_DATA_HOME_ENV, XDG_STATE_HOME_ENV,
  deriveIsolatedServiceIdentity, normalizeOrcaHome, readAbsoluteEnvPath, readNonEmptyEnv, resolveEffectiveHomeDir, resolveXdgConfigHome,
} from "@orca-board/host-runtime";

export { DEFAULT_DARWIN_LABEL, DEFAULT_SERVICE_NAME };

export const ORCA_INSTALL_ROOT_ENV = "ORCA_INSTALL_ROOT";
export const DARWIN_SERVICE_PROCESS_TYPE = "Interactive";

export type ServicePlatform = "linux" | "darwin";

const SERVICE_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/u;

const ABSOLUTE_PATH_ENV_KEYS: readonly string[] = [ORCA_DATA_DIR_ENV, ORCA_STATE_DIR_ENV, ORCA_LOG_DIR_ENV, ORCA_BOARD_DIST_DIR_ENV];
const ABSOLUTE_ONLY_XDG_ENV_KEYS: readonly string[] = [XDG_CONFIG_HOME_ENV, XDG_DATA_HOME_ENV, XDG_STATE_HOME_ENV, "XDG_RUNTIME_DIR"];
const RAW_PASSTHROUGH_ENV_KEYS: readonly string[] = [ORCA_HC_BIN_ENV, ORCA_TAILSCALE_BIN_ENV, ORCA_TAILSCALE_APP_BIN_ENV, "HC_SESSION"];

export interface ServiceIdentity {
  readonly serviceName: string;
  readonly systemdUnit: string;
  readonly darwinLabel: string;
}

export interface ServicePaths {
  readonly unitDir: string;
  readonly serviceFile: string;
  readonly envFile: string | null;
}

export interface ServiceDefinitionSpec {
  readonly platform: ServicePlatform;
  readonly identity: ServiceIdentity;
  readonly paths: ServicePaths;
  readonly nodePath: string;
  readonly serverEntryPath: string;
  readonly environment: Readonly<Record<string, string>>;
}

export function normalizeServicePlatform(platform: NodeJS.Platform): ServicePlatform | null {
  return platform === "linux" || platform === "darwin" ? platform : null;
}

export function validateServiceName(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!SERVICE_NAME_PATTERN.test(trimmed) || trimmed.includes("..") || trimmed.endsWith(".service") || trimmed.endsWith(".plist")) {
    return null;
  }
  return trimmed;
}

export function normalizeOptionalValue(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function resolveManagedInstallRoot(
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  const raw = readNonEmptyEnv(env, ORCA_INSTALL_ROOT_ENV);
  if (raw === undefined || !isAbsolute(raw)) return null;
  return resolve(raw);
}

export function resolveManagedInstallPaths(installRoot: string): {
  readonly nodePath: string;
  readonly serverEntryPath: string;
} {
  return {
    nodePath: join(installRoot, "current", "bin", "node"),
    serverEntryPath: join(installRoot, "current", "app", "apps", "server", "src", "index.ts"),
  };
}

function isPathInsideDir(candidate: string, dir: string): boolean {
  return candidate === dir || candidate.startsWith(`${dir}/`);
}

function copyServiceEnvEntries(
  env: Readonly<Record<string, string | undefined>>,
  out: Record<string, string>,
  installRoot: string | null,
): void {
  if (installRoot !== null) out[ORCA_INSTALL_ROOT_ENV] = installRoot;
  for (const key of ABSOLUTE_PATH_ENV_KEYS) {
    const val = readNonEmptyEnv(env, key);
    if (val === undefined) continue;
    const resolvedVal = resolve(val);
    if (installRoot !== null && key === ORCA_BOARD_DIST_DIR_ENV && isPathInsideDir(resolvedVal, installRoot)) continue;
    out[key] = resolvedVal;
  }
  for (const key of ABSOLUTE_ONLY_XDG_ENV_KEYS) {
    const val = readAbsoluteEnvPath(env, key);
    if (val !== undefined) out[key] = val;
  }
  for (const key of RAW_PASSTHROUGH_ENV_KEYS) {
    const val = readNonEmptyEnv(env, key);
    if (val !== undefined) out[key] = val;
  }
}

export function resolveServiceIdentity(params: {
  readonly explicitName?: string;
  readonly isolated: boolean;
  readonly orcaHome?: string;
}): { readonly ok: true; readonly identity: ServiceIdentity } | { readonly ok: false; readonly invalidName: string } {
  if (params.explicitName !== undefined) {
    const valid = validateServiceName(params.explicitName);
    if (valid === null) return { ok: false, invalidName: params.explicitName };
    return {
      ok: true,
      identity: {
        serviceName: valid,
        systemdUnit: `${valid}.service`,
        darwinLabel: valid.includes(".") ? valid : `io.orca-board.${valid}`,
      },
    };
  }
  const normalizedHome = normalizeOptionalValue(params.orcaHome);
  if (params.isolated && normalizedHome !== undefined) {
    return {
      ok: true,
      identity: deriveIsolatedServiceIdentity(normalizedHome),
    };
  }
  return {
    ok: true,
    identity: { serviceName: DEFAULT_SERVICE_NAME, systemdUnit: `${DEFAULT_SERVICE_NAME}.service`, darwinLabel: DEFAULT_DARWIN_LABEL },
  };
}

export function resolveServiceFiles(params: {
  readonly platform: ServicePlatform;
  readonly homeDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stateDir: string;
  readonly identity: ServiceIdentity;
}): ServicePaths {
  const effectiveHome = resolveEffectiveHomeDir(params.env, params.homeDir);
  if (params.platform === "linux") {
    const unitDir = join(resolveXdgConfigHome({ env: params.env, homeDir: params.homeDir }), "systemd", "user");
    return {
      unitDir,
      serviceFile: join(unitDir, params.identity.systemdUnit),
      envFile: join(params.stateDir, `${params.identity.serviceName}.env`),
    };
  }
  const unitDir = join(effectiveHome, "Library", "LaunchAgents");
  return {
    unitDir,
    serviceFile: join(unitDir, `${params.identity.darwinLabel}.plist`),
    envFile: null,
  };
}

function isPathInsideInstallVersions(candidate: string, installRoot: string | null | undefined): boolean {
  if (installRoot === null || installRoot === undefined) return false;
  const versionsDir = join(resolve(installRoot), "versions");
  const resolvedCandidate = resolve(candidate);
  return resolvedCandidate === versionsDir || resolvedCandidate.startsWith(`${versionsDir}/`);
}

export function buildServicePath(params: {
  readonly platform: ServicePlatform;
  readonly envPath: string | undefined;
  readonly nodePath: string;
  readonly homeDir: string;
  readonly installRoot?: string | null;
}): string {
  const candidates: string[] = [dirname(params.nodePath)];
  if (params.envPath !== undefined) {
    candidates.push(...params.envPath.split(":"));
  }
  candidates.push(join(params.homeDir, ".local", "bin"));
  if (params.platform === "darwin") {
    candidates.push("/opt/homebrew/bin", "/usr/local/bin"); // STOPGAP(#1702)
  } else {
    candidates.push("/usr/local/bin"); // STOPGAP(#1702)
  }
  candidates.push("/usr/bin", "/bin", "/usr/sbin", "/sbin");
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const seg of candidates) {
    const trimmed = seg.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    if (isPathInsideInstallVersions(trimmed, params.installRoot)) continue;
    seen.add(trimmed);
    unique.push(trimmed);
  }
  return unique.join(":");
}

export function buildServiceEnvironment(params: {
  readonly platform: ServicePlatform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly nodePath: string;
  readonly orcaHome?: string;
  readonly portOverride?: number;
}): Readonly<Record<string, string>> {
  const effectiveHome = resolveEffectiveHomeDir(params.env, params.homeDir);
  const installRoot = resolveManagedInstallRoot(params.env);
  const out: Record<string, string> = {
    HOME: effectiveHome,
    PATH: buildServicePath({
      platform: params.platform,
      envPath: params.env["PATH"],
      nodePath: params.nodePath,
      homeDir: effectiveHome,
      installRoot,
    }),
    ORCA_SERVICE_MODE: "1",
  };
  const orcaHome = normalizeOrcaHome(params.orcaHome, params.env);
  if (orcaHome !== undefined) out[ORCA_HOME_ENV] = orcaHome;
  const portVal = params.portOverride !== undefined ? String(params.portOverride) : readNonEmptyEnv(params.env, ORCA_PORT_ENV);
  if (portVal !== undefined) out[ORCA_PORT_ENV] = portVal;
  copyServiceEnvEntries(params.env, out, installRoot);
  return out;
}

function escapeSystemdPath(value: string): string {
  return value.replaceAll("%", "%%");
}

function quoteSystemdArg(value: string): string {
  const escaped = value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%");
  return `"${escaped}"`;
}

function escapeSystemdEnvValue(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r");
}

export function renderSystemdEnvFile(
  environment: Readonly<Record<string, string>>,
): string {
  const keys = Object.keys(environment).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const lines = keys.map((key) => {
    const val = environment[key] ?? "";
    return `${key}="${escapeSystemdEnvValue(val)}"`;
  });
  return `${lines.join("\n")}\n`;
}

export function renderSystemdUnit(spec: ServiceDefinitionSpec): string {
  const envLine =
    spec.paths.envFile !== null
      ? `EnvironmentFile=${escapeSystemdPath(spec.paths.envFile)}`
      : null;
  const lines = [
    "[Unit]",
    "Description=orca-board local backend service",
    "After=network.target",
    "StartLimitIntervalSec=60s",
    "StartLimitBurst=5",
    "",
    "[Service]",
    "Type=simple",
    ...(envLine !== null ? [envLine] : []),
    `ExecStart=${quoteSystemdArg(spec.nodePath)} ${quoteSystemdArg(spec.serverEntryPath)}`,
    "Restart=on-failure",
    "RestartSec=2s",
    "KillMode=mixed",
    "KillSignal=SIGTERM",
    "TimeoutStopSec=15s",
    "StandardOutput=null",
    "StandardError=journal",
    "",
    "[Install]",
    "WantedBy=default.target",
  ];
  return `${lines.join("\n")}\n`;
}

function escapeXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

export function renderLaunchdPlist(
  spec: ServiceDefinitionSpec,
  options?: { readonly limitLoadToSessionType?: "Background" },
): string {
  const envKeys = Object.keys(spec.environment).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const envLines = envKeys.map((key) => `    <key>${escapeXml(key)}</key>\n    <string>${escapeXml(spec.environment[key] ?? "")}</string>`);
  const sessionTypeLines = options?.limitLoadToSessionType !== undefined
    ? [`  <key>LimitLoadToSessionType</key>\n  <string>${escapeXml(options.limitLoadToSessionType)}</string>`]
    : [];
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    `  <key>Label</key>\n  <string>${escapeXml(spec.identity.darwinLabel)}</string>`,
    `  <key>ProgramArguments</key>\n  <array>\n    <string>${escapeXml(spec.nodePath)}</string>\n    <string>${escapeXml(spec.serverEntryPath)}</string>\n  </array>`,
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    ...envLines,
    "  </dict>",
    "  <key>RunAtLoad</key>\n  <true/>",
    "  <key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key>\n    <false/>\n  </dict>",
    "  <key>ThrottleInterval</key>\n  <integer>2</integer>",
    "  <key>ExitTimeOut</key>\n  <integer>15</integer>",
    `  <key>ProcessType</key>\n  <string>${DARWIN_SERVICE_PROCESS_TYPE}</string>`,
    ...sessionTypeLines,
    "  <key>StandardOutPath</key>\n  <string>/dev/null</string>",
    "  <key>StandardErrorPath</key>\n  <string>/dev/null</string>",
    "</dict>",
    "</plist>",
  ];
  return `${lines.join("\n")}\n`;
}
