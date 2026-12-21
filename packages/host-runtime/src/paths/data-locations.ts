import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import type { SharedMergedConfig } from "@orca-board/contract";
import {
  CLAUDE_STATUSLINE_WRAPPER_BIN_NAME,
  GH_SHIM_BIN_NAME,
  GIT_SHIM_BIN_NAME,
  LAUNCHER_BIN_NAME,
  ORCA_INSTALL_ROOT_ENV,
  resolveInstallPaths,
  type ResolveInstallPathsOptions,
  type ResolvedInstallPaths,
} from "./install-locations.ts";
import {
  APP_DIR_NAME,
  ORCA_HOME_ENV,
  OWNER_QUOTE_EXCLUDE_FILE_NAME,
  PRIVATE_GITLEAKS_CONFIG_FILE_NAME,
  SHIMS_APP_DIR_NAME,
  XDG_CACHE_HOME_ENV,
  XDG_CONFIG_HOME_ENV,
  XDG_DATA_HOME_ENV,
  XDG_STATE_HOME_ENV,
  normalizeOrcaHome,
  readAbsoluteEnvPath,
  readNonEmptyEnv,
  resolveAccountConfigDir,
  resolveDefaultAppDirs,
  resolveEffectiveHomeDir,
  resolveLegacyShimsInstallDir,
  resolveOptionalAbsDir,
  resolvePrivateGitleaksConfigFile,
  resolveShimsInstallDir,
  resolveSystemHomeDir,
  resolveXdgCacheHome,
  resolveXdgConfigHome,
  resolveXdgDataHome,
  resolveXdgStateHome,
  type DefaultAppDirs,
  type ResolveAccountConfigDirOptions,
} from "./xdg-paths.ts";

export {
  CLAUDE_STATUSLINE_WRAPPER_BIN_NAME,
  GH_SHIM_BIN_NAME,
  GIT_SHIM_BIN_NAME,
  LAUNCHER_BIN_NAME,
  ORCA_HOME_ENV,
  ORCA_INSTALL_ROOT_ENV,
  OWNER_QUOTE_EXCLUDE_FILE_NAME,
  PRIVATE_GITLEAKS_CONFIG_FILE_NAME,
  SHIMS_APP_DIR_NAME,
  XDG_CACHE_HOME_ENV,
  XDG_CONFIG_HOME_ENV,
  XDG_DATA_HOME_ENV,
  XDG_STATE_HOME_ENV,
  normalizeOrcaHome,
  readAbsoluteEnvPath,
  readNonEmptyEnv,
  resolveAccountConfigDir,
  resolveDefaultAppDirs,
  resolveEffectiveHomeDir,
  resolveInstallPaths,
  resolveLegacyShimsInstallDir,
  resolvePrivateGitleaksConfigFile,
  resolveShimsInstallDir,
  resolveSystemHomeDir,
  resolveXdgCacheHome,
  resolveXdgConfigHome,
  resolveXdgDataHome,
  resolveXdgStateHome,
  type DefaultAppDirs,
  type ResolveAccountConfigDirOptions,
  type ResolveInstallPathsOptions,
  type ResolvedInstallPaths,
};

export const ORCA_DATA_DIR_ENV = "ORCA_DATA_DIR";
export const ORCA_STATE_DIR_ENV = "ORCA_STATE_DIR";
export const ORCA_LOG_DIR_ENV = "ORCA_LOG_DIR";
export const ORCA_PORT_ENV = "ORCA_PORT";
export const ORCA_URL_ENV = "ORCA_URL";
export const ORCA_DEFAULT_LOCALE_ENV = "ORCA_DEFAULT_LOCALE";
export const ORCA_MACHINE_NAME_ENV = "ORCA_MACHINE_NAME";

export const LOOPBACK_HOST: SharedMergedConfig["server"]["host"] = "127.0.0.1";
export const DEFAULT_SERVER_PORT = 47821;
export const CONFIG_FILE_NAME = "config.toml";
export const OWNER_CREDENTIAL_FILE_NAME = "owner-credential.json";
export const DB_FILE_NAME = "orca-board.sqlite";
export const BACKUPS_DIR_NAME = "backups";
export const LOCK_FILE_NAME = "server.lock";
export const CLAUDE_CONFIG_DIR_BASENAME = ".claude";
export const CLAUDE_STATUSLINE_STATE_FILE_NAME = "claude-statusline-state.json";
export const CLAUDE_SESSION_QUOTA_DIR_NAME = "claude-session-quota";
export const CLAUDE_SESSION_QUOTA_BY_PID_DIR_NAME = "by-pid";

const ISOLATED_PORT_BASE = 15000;
const ISOLATED_PORT_RANGE = 15000;

export type RuntimeDirKind = "config" | "data" | "state";

export interface FormatRemoteDefaultPathOptions {
  readonly homePrefix?: string;
  readonly subpaths?: readonly string[];
}

export interface ResolveRuntimePathsOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly orcaHomeOverride?: string;
}

export interface ResolveClaudeConfigDirOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly orcaHomeOverride?: string;
  readonly claudeConfigDirOverride?: string;
}

export interface ResolvedRuntimePaths {
  readonly isolated: boolean;
  readonly orcaHomeRoot: string | null;
  readonly configDir: string;
  readonly accountConfigDir: string;
  readonly configFile: string;
  readonly credentialsFile: string;
  readonly dataDir: string;
  readonly dbFile: string;
  readonly backupsDir: string;
  readonly stateDir: string;
  readonly logDir: string;
  readonly lockFile: string;
  readonly claudeStatuslineStateFile: string;
  readonly claudeSessionQuotaDir: string;
  readonly defaultPort: number;
}

export function deriveIsolatedPort(orcaHome: string): number {
  const canonical = resolve(orcaHome.trim());
  const hexPrefix = createHash("sha256")
    .update(`orca-home-port:${canonical}`, "utf8")
    .digest("hex")
    .slice(0, 8);
  const hashInt = Number.parseInt(hexPrefix, 16);
  return ISOLATED_PORT_BASE + (hashInt % ISOLATED_PORT_RANGE);
}

export function getDefaultAppDirSegments(kind: RuntimeDirKind): readonly string[] {
  switch (kind) {
    case "config":
      return [".config", APP_DIR_NAME];
    case "data":
      return [".local", "share", APP_DIR_NAME];
    case "state":
      return [".local", "state", APP_DIR_NAME];
  }
}

export function formatRemoteDefaultPath(
  kind: RuntimeDirKind,
  options?: FormatRemoteDefaultPathOptions,
): string {
  const homePrefix = options?.homePrefix ?? "$HOME";
  const segments = [...getDefaultAppDirSegments(kind), ...(options?.subpaths ?? [])];
  return [homePrefix, ...segments].join("/");
}

/**
 * Resolves the target Claude Code config directory for statusline installation.
 * Normal mode defaults to `<effectiveHome>/.claude`, deliberately ignoring
 * inherited `CLAUDE_CONFIG_DIR` unless `claudeConfigDirOverride` is explicitly
 * supplied; isolated mode (`ORCA_HOME` or `orcaHomeOverride`) defaults to
 * `<orcaHomeRoot>/claude`.
 */
export function resolveClaudeConfigDir(
  options?: ResolveClaudeConfigDirOptions,
): string {
  const explicitOverride = options?.claudeConfigDirOverride?.trim();
  if (explicitOverride !== undefined && explicitOverride.length > 0) {
    return resolve(explicitOverride);
  }
  const env = options?.env ?? process.env;
  const orcaHomeRoot = normalizeOrcaHome(options?.orcaHomeOverride, env) ?? null;
  if (orcaHomeRoot !== null) {
    return join(orcaHomeRoot, "claude");
  }
  const effectiveHome = resolveEffectiveHomeDir(env, options?.homeDir);
  return join(effectiveHome, CLAUDE_CONFIG_DIR_BASENAME);
}

export function resolveRuntimePaths(
  options?: ResolveRuntimePathsOptions,
): ResolvedRuntimePaths {
  const env = options?.env ?? process.env;
  const accountOpts: ResolveAccountConfigDirOptions = {
    env,
    ...(options?.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
  };
  const defaultDirs = resolveDefaultAppDirs(accountOpts);
  const accountConfigDir = defaultDirs.configDir;
  const orcaHomeRoot = normalizeOrcaHome(options?.orcaHomeOverride, env) ?? null;
  const isolated = orcaHomeRoot !== null;

  const configDir =
    orcaHomeRoot !== null ? join(orcaHomeRoot, "config") : defaultDirs.configDir;
  const baseDataDir =
    orcaHomeRoot !== null ? join(orcaHomeRoot, "data") : defaultDirs.dataDir;
  const baseStateDir =
    orcaHomeRoot !== null ? join(orcaHomeRoot, "state") : defaultDirs.stateDir;

  const dataDir = resolveOptionalAbsDir(env, ORCA_DATA_DIR_ENV, baseDataDir);
  const stateDir = resolveOptionalAbsDir(env, ORCA_STATE_DIR_ENV, baseStateDir);
  const logDir = resolveOptionalAbsDir(env, ORCA_LOG_DIR_ENV, join(stateDir, "logs"));

  return {
    isolated,
    orcaHomeRoot,
    configDir,
    accountConfigDir,
    configFile: join(configDir, CONFIG_FILE_NAME),
    credentialsFile: join(configDir, OWNER_CREDENTIAL_FILE_NAME),
    dataDir,
    dbFile: join(dataDir, DB_FILE_NAME),
    backupsDir: join(dataDir, BACKUPS_DIR_NAME),
    stateDir,
    logDir,
    lockFile: join(stateDir, LOCK_FILE_NAME),
    claudeStatuslineStateFile: join(stateDir, CLAUDE_STATUSLINE_STATE_FILE_NAME),
    claudeSessionQuotaDir: join(stateDir, CLAUDE_SESSION_QUOTA_DIR_NAME),
    defaultPort:
      orcaHomeRoot !== null
        ? deriveIsolatedPort(orcaHomeRoot)
        : DEFAULT_SERVER_PORT,
  };
}
