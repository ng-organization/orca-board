import { join } from "node:path";
import {
  XDG_CACHE_HOME_ENV,
  XDG_DATA_HOME_ENV,
  readAbsoluteEnvPath,
  resolveEffectiveHomeDir,
  resolveSystemHomeDir,
} from "@orca-board/host-runtime";

const PLAYWRIGHT_BROWSERS_PATH_ENV = "PLAYWRIGHT_BROWSERS_PATH";
const PNPM_HOME_ENV = "PNPM_HOME";
const PNPM_CACHE_DIR_ENV = "pnpm_config_cache_dir";
const PNPM_STORE_DIR_ENV = "pnpm_config_store_dir";
const LOCALAPPDATA_ENV = "LOCALAPPDATA";

function hasNonEmptyEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  disallowZero = false,
): boolean {
  const raw = env[key]?.trim();
  if (raw === undefined || raw.length === 0) {
    return false;
  }
  return disallowZero ? raw !== "0" : true;
}

function resolveLocalAppData(
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
): string {
  const localAppData = env[LOCALAPPDATA_ENV]?.trim();
  return localAppData !== undefined && localAppData.length > 0
    ? localAppData
    : join(homeDir, "AppData", "Local");
}

function resolveLinuxCacheBase(
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
  useSystemHome: boolean,
): string {
  const xdgCache = useSystemHome
    ? undefined
    : readAbsoluteEnvPath(env, XDG_CACHE_HOME_ENV);
  return xdgCache ?? join(homeDir, ".cache");
}

function resolveLinuxDataBase(
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
  useSystemHome: boolean,
): string {
  const xdgData = useSystemHome
    ? undefined
    : readAbsoluteEnvPath(env, XDG_DATA_HOME_ENV);
  return xdgData ?? join(homeDir, ".local", "share");
}

function resolveDefaultPlaywrightCacheDir(
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
  useSystemHome: boolean,
): string {
  if (process.platform === "darwin") {
    return join(homeDir, "Library", "Caches", "ms-playwright");
  }
  if (process.platform === "win32") {
    return join(resolveLocalAppData(env, homeDir), "ms-playwright");
  }
  return join(resolveLinuxCacheBase(env, homeDir, useSystemHome), "ms-playwright");
}

function resolveDefaultPnpmCacheDir(
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
  useSystemHome: boolean,
): string {
  if (process.platform === "darwin") {
    return join(homeDir, "Library", "Caches", "pnpm");
  }
  if (process.platform === "win32") {
    return join(resolveLocalAppData(env, homeDir), "pnpm-cache");
  }
  return join(resolveLinuxCacheBase(env, homeDir, useSystemHome), "pnpm");
}

function resolveDefaultPnpmHomeDir(
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
  useSystemHome: boolean,
): string {
  if (process.platform === "darwin") {
    return join(homeDir, "Library", "pnpm");
  }
  if (process.platform === "win32") {
    return join(resolveLocalAppData(env, homeDir), "pnpm");
  }
  return join(resolveLinuxDataBase(env, homeDir, useSystemHome), "pnpm");
}

function resolveDefaultPnpmStoreDir(
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
  useSystemHome: boolean,
): string {
  const configuredPnpmHome = readAbsoluteEnvPath(env, PNPM_HOME_ENV);
  if (configuredPnpmHome !== undefined) {
    return join(configuredPnpmHome, "store");
  }
  return join(resolveDefaultPnpmHomeDir(env, homeDir, useSystemHome), "store");
}

/**
 * Pins only the external tool caches required by existing tests before HOME and
 * XDG directories are redirected to per-file temporary directories:
 * - PLAYWRIGHT_BROWSERS_PATH: board e2e tests launch the preinstalled headless Chromium shell.
 * - PNPM_HOME / pnpm_config_cache_dir / pnpm_config_store_dir: offline pnpm install e2e test
 *   needs the existing pnpm package-manager-store, metadata cache, and content-addressable store.
 */
export function pinTestRunnerCaches(
  targetEnv: Record<string, string | undefined> = process.env,
  options?: { readonly useSystemHome?: boolean },
): void {
  const useSystemHome = options?.useSystemHome === true;
  const homeDir = useSystemHome
    ? resolveSystemHomeDir()
    : resolveEffectiveHomeDir(targetEnv);

  if (!hasNonEmptyEnv(targetEnv, PLAYWRIGHT_BROWSERS_PATH_ENV, true)) {
    targetEnv[PLAYWRIGHT_BROWSERS_PATH_ENV] = resolveDefaultPlaywrightCacheDir(
      targetEnv,
      homeDir,
      useSystemHome,
    );
  }
  if (!hasNonEmptyEnv(targetEnv, PNPM_HOME_ENV)) {
    targetEnv[PNPM_HOME_ENV] = resolveDefaultPnpmHomeDir(
      targetEnv,
      homeDir,
      useSystemHome,
    );
  }
  if (!hasNonEmptyEnv(targetEnv, PNPM_CACHE_DIR_ENV)) {
    targetEnv[PNPM_CACHE_DIR_ENV] = resolveDefaultPnpmCacheDir(
      targetEnv,
      homeDir,
      useSystemHome,
    );
  }
  if (!hasNonEmptyEnv(targetEnv, PNPM_STORE_DIR_ENV)) {
    targetEnv[PNPM_STORE_DIR_ENV] = resolveDefaultPnpmStoreDir(
      targetEnv,
      homeDir,
      useSystemHome,
    );
  }
}
