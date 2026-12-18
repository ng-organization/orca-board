import { createHash } from "node:crypto";
import { homedir, userInfo } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { SharedMergedConfig } from "@orca-board/contract";

export const ORCA_HOME_ENV = "ORCA_HOME";
export const ORCA_DATA_DIR_ENV = "ORCA_DATA_DIR";
export const ORCA_STATE_DIR_ENV = "ORCA_STATE_DIR";
export const ORCA_LOG_DIR_ENV = "ORCA_LOG_DIR";
export const ORCA_PORT_ENV = "ORCA_PORT";
export const ORCA_URL_ENV = "ORCA_URL";
export const ORCA_DEFAULT_LOCALE_ENV = "ORCA_DEFAULT_LOCALE";
export const XDG_CONFIG_HOME_ENV = "XDG_CONFIG_HOME";
export const XDG_DATA_HOME_ENV = "XDG_DATA_HOME";
export const XDG_STATE_HOME_ENV = "XDG_STATE_HOME";
export const XDG_CACHE_HOME_ENV = "XDG_CACHE_HOME";

export const LOOPBACK_HOST: SharedMergedConfig["server"]["host"] = "127.0.0.1";
export const DEFAULT_SERVER_PORT = 47821;
export const CONFIG_FILE_NAME = "config.toml";
export const OWNER_CREDENTIAL_FILE_NAME = "owner-credential.json";
export const PRIVATE_GITLEAKS_CONFIG_FILE_NAME = "gitleaks-private.toml";
export const DB_FILE_NAME = "orca-board.sqlite";
export const BACKUPS_DIR_NAME = "backups";
export const LOCK_FILE_NAME = "server.lock";

const APP_DIR_NAME = "orca-board";
const SHIMS_APP_DIR_NAME = "orca-board-shims";
const LEGACY_SHIMS_SUBDIR_NAME = "shims";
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

export interface ResolveAccountConfigDirOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
}

export interface DefaultAppDirs {
  readonly configDir: string;
  readonly dataDir: string;
  readonly stateDir: string;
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
  readonly defaultPort: number;
}

export function readNonEmptyEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  const raw = env[key];
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function readAbsoluteEnvPath(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  const value = readNonEmptyEnv(env, key);
  return value !== undefined && isAbsolute(value) ? value : undefined;
}

/**
 * Returns the OS account home directory from passwd/userInfo, immune to empty,
 * whitespace, or relative `HOME` values (falling back to `homedir()` only when
 * `userInfo()` is unavailable, e.g. unmapped container UIDs).
 */
export function resolveSystemHomeDir(): string {
  try {
    const dir = userInfo().homedir.trim();
    if (dir.length > 0 && isAbsolute(dir)) {
      return dir;
    }
  } catch (err: unknown) {
    if (!(err instanceof Error)) {
      throw err;
    }
  }
  return homedir();
}

export function resolveEffectiveHomeDir(
  env: Readonly<Record<string, string | undefined>>,
  fallbackHomeDir?: string,
): string {
  const envHome = readAbsoluteEnvPath(env, "HOME");
  if (envHome !== undefined) {
    return envHome;
  }
  const trimmedFallback = fallbackHomeDir?.trim();
  if (
    trimmedFallback !== undefined &&
    trimmedFallback.length > 0 &&
    isAbsolute(trimmedFallback)
  ) {
    return trimmedFallback;
  }
  return resolveSystemHomeDir();
}

export function normalizeOrcaHome(
  orcaHomeOverride?: string,
  env: Readonly<Record<string, string | undefined>> = {},
): string | undefined {
  const overrideTrimmed = orcaHomeOverride?.trim();
  if (overrideTrimmed !== undefined && overrideTrimmed.length > 0) {
    return resolve(overrideTrimmed);
  }
  const envValue = readNonEmptyEnv(env, ORCA_HOME_ENV);
  return envValue !== undefined ? resolve(envValue) : undefined;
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

export function resolveXdgConfigHome(
  options?: ResolveAccountConfigDirOptions,
): string {
  const env = options?.env ?? process.env;
  const effectiveHome = resolveEffectiveHomeDir(env, options?.homeDir);
  return readAbsoluteEnvPath(env, XDG_CONFIG_HOME_ENV) ?? join(effectiveHome, ".config");
}

export function resolveXdgDataHome(
  options?: ResolveAccountConfigDirOptions,
): string {
  const env = options?.env ?? process.env;
  const effectiveHome = resolveEffectiveHomeDir(env, options?.homeDir);
  return (
    readAbsoluteEnvPath(env, XDG_DATA_HOME_ENV) ??
    join(effectiveHome, ".local", "share")
  );
}

export function resolveXdgStateHome(
  options?: ResolveAccountConfigDirOptions,
): string {
  const env = options?.env ?? process.env;
  const effectiveHome = resolveEffectiveHomeDir(env, options?.homeDir);
  return (
    readAbsoluteEnvPath(env, XDG_STATE_HOME_ENV) ??
    join(effectiveHome, ".local", "state")
  );
}

export function resolveXdgCacheHome(
  options?: ResolveAccountConfigDirOptions,
): string {
  const env = options?.env ?? process.env;
  const effectiveHome = resolveEffectiveHomeDir(env, options?.homeDir);
  return (
    readAbsoluteEnvPath(env, XDG_CACHE_HOME_ENV) ??
    join(effectiveHome, ".cache")
  );
}

/**
 * Account-level config directory (never follows `ORCA_HOME`): honors
 * `XDG_CONFIG_HOME` only when absolute per XDG Base Directory Spec 0.8,
 * otherwise falls back to `<effectiveHome>/.config/orca-board`.
 */
export function resolveAccountConfigDir(
  options?: ResolveAccountConfigDirOptions,
): string {
  return join(resolveXdgConfigHome(options), APP_DIR_NAME);
}

export function resolvePrivateGitleaksConfigFile(
  options?: ResolveAccountConfigDirOptions,
): string {
  return join(resolveAccountConfigDir(options), PRIVATE_GITLEAKS_CONFIG_FILE_NAME);
}

/**
 * Default account-level config/data/state directories for `orca-board` in the
 * current environment (ignores `ORCA_HOME`, `ORCA_DATA_DIR`, `ORCA_STATE_DIR`,
 * and `ORCA_LOG_DIR`).
 */
export function resolveDefaultAppDirs(
  options?: ResolveAccountConfigDirOptions,
): DefaultAppDirs {
  return {
    configDir: resolveAccountConfigDir(options),
    dataDir: join(resolveXdgDataHome(options), APP_DIR_NAME),
    stateDir: join(resolveXdgStateHome(options), APP_DIR_NAME),
  };
}

/**
 * Account-level install directory for outbound leak-guard shims (never follows
 * `ORCA_HOME`): `<XDG_DATA_HOME>/orca-board-shims`, or
 * `<effectiveHome>/.local/share/orca-board-shims` when `XDG_DATA_HOME` is
 * unset or relative.
 */
export function resolveShimsInstallDir(
  options?: ResolveAccountConfigDirOptions,
): string {
  return join(resolveXdgDataHome(options), SHIMS_APP_DIR_NAME);
}

/**
 * Legacy shims install directory (`<XDG_DATA_HOME>/orca-board/shims`), kept
 * solely so the installer can detect and migrate old installations.
 */
export function resolveLegacyShimsInstallDir(
  options?: ResolveAccountConfigDirOptions,
): string {
  return join(resolveXdgDataHome(options), APP_DIR_NAME, LEGACY_SHIMS_SUBDIR_NAME);
}

function resolveOptionalAbsDir(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  fallback: string,
): string {
  const raw = readNonEmptyEnv(env, key);
  return raw !== undefined ? resolve(raw) : fallback;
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
    defaultPort:
      orcaHomeRoot !== null
        ? deriveIsolatedPort(orcaHomeRoot)
        : DEFAULT_SERVER_PORT,
  };
}
