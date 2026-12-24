import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ORCA_ISOLATED_RUN_ENV, resolveSystemHomeDir } from "@orca-board/host-runtime";

export const ORCA_SHORT_SOCKET_DIR_ENV = "ORCA_SHORT_SOCKET_DIR";
export const ORCA_SHORT_SOCKET_BASE_DIR_ENV = "ORCA_SHORT_SOCKET_BASE_DIR";
export const ORCA_TEST_CLEANUP_STALE_MS_ENV = "ORCA_TEST_CLEANUP_STALE_MS";
export const ORCA_TEST_COMPILE_CACHE_DIR_ENV = "ORCA_TEST_COMPILE_CACHE_DIR";
export const ORCA_TEST_COMPILE_CACHE_MAX_BYTES_ENV = "ORCA_TEST_COMPILE_CACHE_MAX_BYTES";
export const NODE_COMPILE_CACHE_ENV = "NODE_COMPILE_CACHE";

const DEFAULT_SHORT_SOCKET_BASE_DIR = "/tmp";
const CONFIG_FILE_NAME = "test-temp-cleanup.toml";
const DEFAULT_CONFIG_PATH = join(dirname(fileURLToPath(import.meta.url)), CONFIG_FILE_NAME);
const COMPILE_CACHE_DIR_NAME = "orca-board-node-compile-cache";
const NON_NEGATIVE_INTEGER_PATTERN = /^\d+$/u;
const TOML_KEY_VALUE_PATTERN = /^([a-z_]+)\s*=\s*(.+)$/u;
const ALLOWED_CONFIG_KEYS = new Set(["stale_ms", "compile_cache_max_bytes"]);

export interface TempCleanupDefaults {
  readonly staleMs: number;
  readonly compileCacheMaxBytes: number;
}

export interface TempCleanupConfig {
  readonly staleMs: number;
  readonly compileCacheDir: string;
  readonly compileCacheMaxBytes: number;
  readonly shortSocketBaseDir: string;
}

function parseNonNegativeIntValue(raw: string, label: string): number {
  if (!NON_NEGATIVE_INTEGER_PATTERN.test(raw)) {
    throw new Error(`Invalid ${label}: expected a non-negative integer, got "${raw}".`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid ${label}: integer value out of safe range ("${raw}").`);
  }
  return parsed;
}

function parseNonNegativeIntEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  fallback: number,
): number {
  const raw = env[key];
  return raw === undefined ? fallback : parseNonNegativeIntValue(raw, key);
}

function parseConfigEntries(rawText: string, configPath: string): Map<string, number> {
  const values = new Map<string, number>();
  const lines = rawText.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? "").trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const match = TOML_KEY_VALUE_PATTERN.exec(trimmed);
    const key = match?.[1];
    const value = match?.[2]?.trim();
    if (key === undefined || value === undefined || !ALLOWED_CONFIG_KEYS.has(key)) {
      throw new Error(`Invalid line ${String(i + 1)} in temp cleanup config ${configPath}.`);
    }
    if (values.has(key)) {
      throw new Error(`Duplicate key "${key}" on line ${String(i + 1)} in ${configPath}.`);
    }
    values.set(key, parseNonNegativeIntValue(value, `${CONFIG_FILE_NAME}.${key}`));
  }
  return values;
}

export function loadTempCleanupDefaults(configPath: string = DEFAULT_CONFIG_PATH): TempCleanupDefaults {
  let rawText: string;
  try {
    rawText = readFileSync(configPath, "utf8");
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to read temp cleanup config file ${configPath}: ${detail}.`, { cause: err });
  }
  const entries = parseConfigEntries(rawText, configPath);
  const staleMs = entries.get("stale_ms");
  const compileCacheMaxBytes = entries.get("compile_cache_max_bytes");
  if (staleMs === undefined) {
    throw new Error(`Missing required key "stale_ms" in ${configPath}.`);
  }
  if (compileCacheMaxBytes === undefined) {
    throw new Error(`Missing required key "compile_cache_max_bytes" in ${configPath}.`);
  }
  return { staleMs, compileCacheMaxBytes };
}

export function resolveDefaultCompileCacheDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const homeDir = resolveSystemHomeDir();
  if (platform === "darwin") {
    return join(homeDir, "Library", "Caches", COMPILE_CACHE_DIR_NAME);
  }
  if (platform === "win32") {
    const localAppData = env["LOCALAPPDATA"]?.trim();
    const base = localAppData !== undefined && localAppData.length > 0 && isAbsolute(localAppData)
      ? localAppData
      : join(homeDir, "AppData", "Local");
    return join(base, COMPILE_CACHE_DIR_NAME);
  }
  const xdgCache = env["XDG_CACHE_HOME"]?.trim();
  const base = xdgCache !== undefined && xdgCache.length > 0 && isAbsolute(xdgCache)
    ? xdgCache
    : join(homeDir, ".cache");
  return join(base, COMPILE_CACHE_DIR_NAME);
}

function resolveAbsoluteDirEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  fallback: string,
): string {
  const raw = env[key];
  if (raw === undefined || raw.trim().length === 0) {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!isAbsolute(trimmed)) {
    throw new Error(`Invalid ${key}: expected an absolute path, got "${trimmed}".`);
  }
  return resolve(trimmed);
}

/**
 * 隔离运行里沿用外层已经定好的编译缓存目录：嵌套子 vitest 的环境是用例从零拼的，按它的 XDG_CACHE_HOME 重算
 * 会落进用例最后要删的目录（#1729）。只在隔离运行里沿用：启动时会按大小上限清这个目录，开发者自己
 * shell 里设的缓存目录不能拿来清。
 */
function resolveFallbackCompileCacheDir(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform | undefined,
): string {
  const isolated = (env[ORCA_ISOLATED_RUN_ENV]?.trim() ?? "").length > 0;
  const inherited = env[NODE_COMPILE_CACHE_ENV]?.trim() ?? "";
  if (isolated && isAbsolute(inherited)) {
    return resolve(inherited);
  }
  return resolveDefaultCompileCacheDir(env, platform);
}

export function resolveTempCleanupConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options?: { readonly configPath?: string; readonly platform?: NodeJS.Platform },
): TempCleanupConfig {
  const defaults = loadTempCleanupDefaults(options?.configPath);
  return {
    staleMs: parseNonNegativeIntEnv(env, ORCA_TEST_CLEANUP_STALE_MS_ENV, defaults.staleMs),
    compileCacheMaxBytes: parseNonNegativeIntEnv(
      env,
      ORCA_TEST_COMPILE_CACHE_MAX_BYTES_ENV,
      defaults.compileCacheMaxBytes,
    ),
    compileCacheDir: resolveAbsoluteDirEnv(
      env,
      ORCA_TEST_COMPILE_CACHE_DIR_ENV,
      resolveFallbackCompileCacheDir(env, options?.platform),
    ),
    shortSocketBaseDir: resolveAbsoluteDirEnv(
      env,
      ORCA_SHORT_SOCKET_BASE_DIR_ENV,
      DEFAULT_SHORT_SOCKET_BASE_DIR,
    ),
  };
}

export function resolveInitialSystemTmpDir(): string {
  const raw = tmpdir();
  if (!existsSync(raw)) {
    mkdirSync(raw, { recursive: true, mode: 0o700 });
  }
  return realpathSync(raw);
}
