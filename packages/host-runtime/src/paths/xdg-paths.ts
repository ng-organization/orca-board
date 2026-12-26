import { homedir, userInfo } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export const ORCA_HOME_ENV = "ORCA_HOME";
export const XDG_CONFIG_HOME_ENV = "XDG_CONFIG_HOME";
export const XDG_DATA_HOME_ENV = "XDG_DATA_HOME";
export const XDG_STATE_HOME_ENV = "XDG_STATE_HOME";
export const XDG_CACHE_HOME_ENV = "XDG_CACHE_HOME";

export const APP_DIR_NAME = "orca-board";
export const SHIMS_APP_DIR_NAME = "orca-board-shims";
const LEGACY_SHIMS_SUBDIR_NAME = "shims";
export const PRIVATE_GITLEAKS_CONFIG_FILE_NAME = "gitleaks-private.toml";
export const OWNER_QUOTE_EXCLUDE_FILE_NAME = "owner-quote-exclude.txt";

export interface ResolveAccountConfigDirOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
}

export interface DefaultAppDirs {
  readonly configDir: string;
  readonly dataDir: string;
  readonly stateDir: string;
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

export function resolveOptionalAbsDir(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  fallback: string,
): string {
  const raw = readNonEmptyEnv(env, key);
  return raw !== undefined ? resolve(raw) : fallback;
}

// https://nodejs.org/api/os.html#osuserinfooptions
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

// https://specifications.freedesktop.org/basedir-spec/latest/
export function resolveXdgConfigHome(
  options?: ResolveAccountConfigDirOptions,
): string {
  const env = options?.env ?? process.env;
  const effectiveHome = resolveEffectiveHomeDir(env, options?.homeDir);
  return readAbsoluteEnvPath(env, XDG_CONFIG_HOME_ENV) ?? join(effectiveHome, ".config");
}

// https://specifications.freedesktop.org/basedir-spec/latest/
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

export function resolveDefaultAppDirs(
  options?: ResolveAccountConfigDirOptions,
): DefaultAppDirs {
  return {
    configDir: resolveAccountConfigDir(options),
    dataDir: join(resolveXdgDataHome(options), APP_DIR_NAME),
    stateDir: join(resolveXdgStateHome(options), APP_DIR_NAME),
  };
}

export function resolveShimsInstallDir(
  options?: ResolveAccountConfigDirOptions,
): string {
  return join(resolveXdgDataHome(options), SHIMS_APP_DIR_NAME);
}

export function resolveLegacyShimsInstallDir(
  options?: ResolveAccountConfigDirOptions,
): string {
  return join(resolveXdgDataHome(options), APP_DIR_NAME, LEGACY_SHIMS_SUBDIR_NAME);
}
