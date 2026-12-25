import { isAbsolute, join, resolve } from "node:path";
import {
  ORCA_DATA_DIR_ENV,
  ORCA_DEFAULT_LOCALE_ENV,
  ORCA_HOME_ENV,
  ORCA_LOG_DIR_ENV,
  ORCA_MACHINE_NAME_ENV,
  ORCA_PORT_ENV,
  ORCA_STATE_DIR_ENV,
  ORCA_URL_ENV,
  XDG_CACHE_HOME_ENV,
  XDG_CONFIG_HOME_ENV,
  XDG_DATA_HOME_ENV,
  XDG_STATE_HOME_ENV,
  resolveSystemHomeDir,
} from "../paths/data-locations.ts";
import {
  ORCA_ISOLATED_RUN_ENV,
  canonicalizePath,
  pathsOverlap,
} from "../paths/owner-copy.ts";

export const HOME_ENV = "HOME";
const TMPDIR_ENV = "TMPDIR";
const TMP_ENV = "TMP";
const TEMP_ENV = "TEMP";
export const XDG_RUNTIME_DIR_ENV = "XDG_RUNTIME_DIR";
export const DBUS_SESSION_BUS_ADDRESS_ENV = "DBUS_SESSION_BUS_ADDRESS";
export const DEFAULT_ISOLATED_RUN_MARKER = "1";
const ORCA_SHORT_SOCKET_DIR_ENV = "ORCA_SHORT_SOCKET_DIR";
const NODE_COMPILE_CACHE_ENV = "NODE_COMPILE_CACHE";
const CLAUDE_CONFIG_DIR_ENV = "CLAUDE_CONFIG_DIR";
const AGY_SWAP_HOME_ENV = "AGY_SWAP_HOME";
const AGY_SWAP_GEMINI_DIR_ENV = "AGY_SWAP_GEMINI_DIR";

export const TEST_ISOLATION_SCRUBBED_ENV_KEYS: readonly string[] = [
  ORCA_HOME_ENV,
  ORCA_DATA_DIR_ENV,
  ORCA_STATE_DIR_ENV,
  ORCA_LOG_DIR_ENV,
  ORCA_PORT_ENV,
  ORCA_URL_ENV,
  ORCA_DEFAULT_LOCALE_ENV,
  ORCA_MACHINE_NAME_ENV,
  CLAUDE_CONFIG_DIR_ENV,
  AGY_SWAP_HOME_ENV,
  AGY_SWAP_GEMINI_DIR_ENV,
];

export interface IsolatedTestEnvDirs {
  readonly rootDir: string;
  readonly homeDir: string;
  readonly xdgConfigHome: string;
  readonly xdgDataHome: string;
  readonly xdgStateHome: string;
  readonly xdgCacheHome: string;
  readonly xdgRuntimeDir: string;
  readonly tmpDir: string;
  readonly dbusSessionBusAddress: string;
}

export interface BuildIsolatedTestEnvOptions {
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly markerValue?: string;
}

export interface BuiltIsolatedTestEnv {
  readonly dirs: IsolatedTestEnvDirs;
  readonly env: Record<string, string | undefined>;
  readonly markerValue: string;
  readonly scrubbedKeys: readonly string[];
}

export interface AppliedIsolatedTestEnv {
  readonly dirs: IsolatedTestEnvDirs;
  readonly markerValue: string;
}

export interface PatchSubprocessIsolationEnvOptions {
  readonly markerValue: string;
  readonly fallbackRuntimeDir: string;
  readonly dbusSessionBusAddress: string;
  readonly fallbackTmpDir?: string;
  readonly shortSocketDir?: string;
  readonly nodeCompileCacheDir?: string;
  readonly realRuntimeDirs?: readonly string[];
  readonly fallbackBaseEnv?: Readonly<Record<string, string | undefined>>;
}

function resolveMarkerValue(rawMarker?: string): string {
  const trimmed = rawMarker?.trim();
  if (trimmed !== undefined && trimmed.length > 0) {
    return trimmed;
  }
  return DEFAULT_ISOLATED_RUN_MARKER;
}

function computeIsolationDirs(rootDir: string): IsolatedTestEnvDirs {
  const trimmed = rootDir.trim();
  if (trimmed.length === 0) {
    throw new Error("Test isolation root directory must be a non-empty path.");
  }
  const resolvedRoot = resolve(trimmed);
  const xdgRuntimeDir = join(resolvedRoot, "run");
  return {
    rootDir: resolvedRoot,
    homeDir: join(resolvedRoot, "home"),
    xdgConfigHome: join(resolvedRoot, "xdg", "config"),
    xdgDataHome: join(resolvedRoot, "xdg", "data"),
    xdgStateHome: join(resolvedRoot, "xdg", "state"),
    xdgCacheHome: join(resolvedRoot, "xdg", "cache"),
    xdgRuntimeDir,
    tmpDir: join(resolvedRoot, "tmp"),
    dbusSessionBusAddress: `unix:path=${join(xdgRuntimeDir, "no-such-bus")}`,
  };
}

function buildIsolatedEntries(
  dirs: IsolatedTestEnvDirs,
  markerValue: string,
): Readonly<Record<string, string>> {
  return {
    [HOME_ENV]: dirs.homeDir,
    [XDG_CONFIG_HOME_ENV]: dirs.xdgConfigHome,
    [XDG_DATA_HOME_ENV]: dirs.xdgDataHome,
    [XDG_STATE_HOME_ENV]: dirs.xdgStateHome,
    [XDG_CACHE_HOME_ENV]: dirs.xdgCacheHome,
    [XDG_RUNTIME_DIR_ENV]: dirs.xdgRuntimeDir,
    [TMPDIR_ENV]: dirs.tmpDir,
    [TMP_ENV]: dirs.tmpDir,
    [TEMP_ENV]: dirs.tmpDir,
    [DBUS_SESSION_BUS_ADDRESS_ENV]: dirs.dbusSessionBusAddress,
    [ORCA_ISOLATED_RUN_ENV]: markerValue,
  };
}

export function buildIsolatedTestEnv(
  rootDir: string,
  options?: BuildIsolatedTestEnvOptions,
): BuiltIsolatedTestEnv {
  const dirs = computeIsolationDirs(rootDir);
  const markerValue = resolveMarkerValue(options?.markerValue);
  const env: Record<string, string | undefined> =
    options?.baseEnv !== undefined ? { ...options.baseEnv } : {};

  for (const key of TEST_ISOLATION_SCRUBBED_ENV_KEYS) {
    Reflect.deleteProperty(env, key);
  }
  Object.assign(env, buildIsolatedEntries(dirs, markerValue));

  return {
    dirs,
    env,
    markerValue,
    scrubbedKeys: TEST_ISOLATION_SCRUBBED_ENV_KEYS,
  };
}

export function applyIsolatedTestEnvToProcess(
  rootDir: string,
  targetEnv: Record<string, string | undefined> = process.env,
  options?: Pick<BuildIsolatedTestEnvOptions, "markerValue">,
): AppliedIsolatedTestEnv {
  const built = buildIsolatedTestEnv(rootDir, options);
  for (const key of built.scrubbedKeys) {
    Reflect.deleteProperty(targetEnv, key);
  }
  for (const [key, value] of Object.entries(built.env)) {
    if (value !== undefined) {
      targetEnv[key] = value;
    }
  }
  return {
    dirs: built.dirs,
    markerValue: built.markerValue,
  };
}

function collectDisallowedRuntimeDirs(extraRealDirs?: readonly string[]): readonly string[] {
  const dirs: string[] = [canonicalizePath(resolveSystemHomeDir())];
  if (typeof process.getuid === "function") {
    const uid = String(process.getuid());
    dirs.push(canonicalizePath(`/run/user/${uid}`));
    dirs.push(canonicalizePath(`/var/run/user/${uid}`));
  }
  if (extraRealDirs !== undefined) {
    for (const rawDir of extraRealDirs) {
      const trimmed = rawDir.trim();
      if (trimmed.length > 0 && isAbsolute(trimmed)) {
        dirs.push(canonicalizePath(trimmed));
      }
    }
  }
  return dirs;
}

function shouldReplaceRuntimeDir(
  candidate: string | undefined,
  disallowedDirs: readonly string[],
): boolean {
  if (candidate === undefined) {
    return true;
  }
  const trimmed = candidate.trim();
  if (trimmed.length === 0 || !isAbsolute(trimmed)) {
    return true;
  }
  const canonical = canonicalizePath(trimmed);
  return disallowedDirs.some((disallowed) => pathsOverlap(canonical, disallowed));
}

function fillMissingAbsoluteEnv(
  target: Record<string, string | undefined>,
  keys: readonly string[],
  fallback: string | undefined,
): void {
  if (fallback === undefined || fallback.trim().length === 0) {
    return;
  }
  for (const key of keys) {
    const value = target[key]?.trim();
    if (value === undefined || value.length === 0 || !isAbsolute(value)) {
      target[key] = fallback;
    }
  }
}

export function patchSubprocessIsolationEnv(
  inputEnv: Readonly<Record<string, string | undefined>> | undefined,
  options: PatchSubprocessIsolationEnvOptions,
): Record<string, string | undefined> {
  const base = inputEnv ?? options.fallbackBaseEnv ?? process.env;
  const next: Record<string, string | undefined> = { ...base };
  const markerValue = resolveMarkerValue(options.markerValue);
  const disallowed = collectDisallowedRuntimeDirs(options.realRuntimeDirs);

  next[ORCA_ISOLATED_RUN_ENV] = markerValue;
  if (next[DBUS_SESSION_BUS_ADDRESS_ENV] !== undefined) {
    next[DBUS_SESSION_BUS_ADDRESS_ENV] = options.dbusSessionBusAddress;
  }

  if (shouldReplaceRuntimeDir(next[XDG_RUNTIME_DIR_ENV], disallowed)) {
    next[XDG_RUNTIME_DIR_ENV] = options.fallbackRuntimeDir;
  }
  fillMissingAbsoluteEnv(next, [TMPDIR_ENV, TMP_ENV, TEMP_ENV], options.fallbackTmpDir);
  fillMissingAbsoluteEnv(next, [ORCA_SHORT_SOCKET_DIR_ENV], options.shortSocketDir);
  fillMissingAbsoluteEnv(next, [NODE_COMPILE_CACHE_ENV], options.nodeCompileCacheDir);
  return next;
}
