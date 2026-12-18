import { dirname, join, resolve } from "node:path";
import {
  DEFAULT_DARWIN_LABEL, DEFAULT_SERVICE_NAME,
  ORCA_BOARD_DIST_DIR_ENV, ORCA_DATA_DIR_ENV, ORCA_HC_BIN_ENV, ORCA_HOME_ENV, ORCA_LOG_DIR_ENV, ORCA_PORT_ENV, ORCA_STATE_DIR_ENV, ORCA_TAILSCALE_APP_BIN_ENV, ORCA_TAILSCALE_BIN_ENV,
  XDG_CONFIG_HOME_ENV, XDG_DATA_HOME_ENV, XDG_STATE_HOME_ENV,
  deriveIsolatedServiceIdentity, normalizeOrcaHome, readAbsoluteEnvPath, readNonEmptyEnv, resolveEffectiveHomeDir, resolveXdgConfigHome,
} from "@orca-board/host-runtime";

export { DEFAULT_DARWIN_LABEL, DEFAULT_SERVICE_NAME };

export type ServicePlatform = "linux" | "darwin";

const SERVICE_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/u;

const ABSOLUTE_PATH_ENV_KEYS: readonly string[] = [ORCA_DATA_DIR_ENV, ORCA_STATE_DIR_ENV, ORCA_LOG_DIR_ENV];
const ABSOLUTE_ONLY_XDG_ENV_KEYS: readonly string[] = [XDG_CONFIG_HOME_ENV, XDG_DATA_HOME_ENV, XDG_STATE_HOME_ENV, "XDG_RUNTIME_DIR"];
const RAW_PASSTHROUGH_ENV_KEYS: readonly string[] = [ORCA_HC_BIN_ENV, ORCA_TAILSCALE_BIN_ENV, ORCA_TAILSCALE_APP_BIN_ENV, ORCA_BOARD_DIST_DIR_ENV, "HC_SESSION"];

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

export function normalizeServicePlatform(
  platform: NodeJS.Platform,
): ServicePlatform | null {
  if (platform === "linux" || platform === "darwin") {
    return platform;
  }
  return null;
}

export function validateServiceName(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!SERVICE_NAME_PATTERN.test(trimmed)) {
    return null;
  }
  if (trimmed.includes("..") || trimmed.endsWith(".service") || trimmed.endsWith(".plist")) {
    return null;
  }
  return trimmed;
}

export function normalizeOptionalValue(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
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

export function buildServicePath(params: {
  readonly platform: ServicePlatform;
  readonly envPath: string | undefined;
  readonly nodePath: string;
  readonly homeDir: string;
}): string {
  const candidates: string[] = [dirname(params.nodePath)];
  if (params.envPath !== undefined) {
    candidates.push(...params.envPath.split(":"));
  }
  candidates.push(join(params.homeDir, ".local", "bin"));
  if (params.platform === "darwin") {
    candidates.push("/opt/homebrew/bin", "/usr/local/bin");
  } else {
    candidates.push("/usr/local/bin");
  }
  candidates.push("/usr/bin", "/bin", "/usr/sbin", "/sbin");
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const seg of candidates) {
    const trimmed = seg.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      unique.push(trimmed);
    }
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
  const out: Record<string, string> = {
    HOME: effectiveHome,
    PATH: buildServicePath({
      platform: params.platform,
      envPath: params.env["PATH"],
      nodePath: params.nodePath,
      homeDir: effectiveHome,
    }),
    ORCA_SERVICE_MODE: "1",
  };
  const orcaHome = normalizeOrcaHome(params.orcaHome, params.env);
  if (orcaHome !== undefined) {
    out[ORCA_HOME_ENV] = orcaHome;
  }
  if (params.portOverride !== undefined) {
    out[ORCA_PORT_ENV] = String(params.portOverride);
  } else {
    const envPort = readNonEmptyEnv(params.env, ORCA_PORT_ENV);
    if (envPort !== undefined) {
      out[ORCA_PORT_ENV] = envPort;
    }
  }
  for (const key of ABSOLUTE_PATH_ENV_KEYS) {
    const val = readNonEmptyEnv(params.env, key);
    if (val !== undefined) out[key] = resolve(val);
  }
  for (const key of ABSOLUTE_ONLY_XDG_ENV_KEYS) {
    const val = readAbsoluteEnvPath(params.env, key);
    if (val !== undefined) out[key] = val;
  }
  for (const key of RAW_PASSTHROUGH_ENV_KEYS) {
    const val = readNonEmptyEnv(params.env, key);
    if (val !== undefined) out[key] = val;
  }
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

export function renderLaunchdPlist(spec: ServiceDefinitionSpec): string {
  const envKeys = Object.keys(spec.environment).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const envLines = envKeys.flatMap((key) => [
    `    <key>${escapeXml(key)}</key>`,
    `    <string>${escapeXml(spec.environment[key] ?? "")}</string>`,
  ]);
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${escapeXml(spec.identity.darwinLabel)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    `    <string>${escapeXml(spec.nodePath)}</string>`,
    `    <string>${escapeXml(spec.serverEntryPath)}</string>`,
    "  </array>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    ...envLines,
    "  </dict>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <dict>",
    "    <key>SuccessfulExit</key>",
    "    <false/>",
    "  </dict>",
    "  <key>ThrottleInterval</key>",
    "  <integer>2</integer>",
    "  <key>ExitTimeOut</key>",
    "  <integer>15</integer>",
    "  <key>ProcessType</key>",
    "  <string>Background</string>",
    "  <key>StandardOutPath</key>",
    "  <string>/dev/null</string>",
    "  <key>StandardErrorPath</key>",
    "  <string>/dev/null</string>",
    "</dict>",
    "</plist>",
  ];
  return `${lines.join("\n")}\n`;
}
