import { readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { findExecutableOnPath, isExecutableRegularFile, safeRealpath } from "../files/atomic-fs.ts";
import { readNonEmptyEnv } from "./data-locations.ts";
import { ORCA_ISOLATED_RUN_ENV } from "./owner-copy.ts";

export interface WellKnownBinDirsOptions {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly homeDir?: string | undefined;
}

export interface ResolveExecutablePathOptions extends WellKnownBinDirsOptions {
  readonly configuredPath?: string | undefined;
  readonly pathText?: string | undefined;
  readonly includeWellKnownDirs?: boolean | undefined;
  readonly strictConfigured?: boolean | undefined;
}

type AddDirFn = (dir: string | undefined) => void;

const FNM_MULTISHELL_PATTERN = /(?:^|[\\/])fnm_multishells(?:[\\/]|$)/u;

function isAbsoluteExecutablePath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value);
}

function isIsolatedEnv(env: Readonly<Record<string, string | undefined>>): boolean {
  return readNonEmptyEnv(env, ORCA_ISOLATED_RUN_ENV) !== undefined;
}

function resolveStableExecutableDir(dir: string): string {
  const absDir = resolve(dir);
  if (!FNM_MULTISHELL_PATTERN.test(absDir)) return absDir;
  return safeRealpath(absDir) ?? absDir;
}

function normalizeFoundExecutable(filePath: string): string {
  const absDir = resolveStableExecutableDir(dirname(filePath));
  return join(absDir, basename(filePath));
}

function isExpectedFsLookupError(err: unknown): boolean {
  if (!(err instanceof Error) || !("code" in err)) return false;
  return err.code === "ENOENT" || err.code === "ENOTDIR" || err.code === "EACCES";
}

function listSubdirsDescending(parentDir: string): readonly string[] {
  try {
    return readdirSync(parentDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  } catch (err: unknown) {
    if (isExpectedFsLookupError(err)) return [];
    throw err;
  }
}

function collectVersionedBinDirs(
  versionsRoot: string,
  suffixSegments: readonly string[],
): readonly string[] {
  return listSubdirsDescending(versionsRoot).map((name) =>
    join(versionsRoot, name, ...suffixSegments),
  );
}

function appendUniqueDir(out: string[], seen: Set<string>, dir: string | undefined): void {
  if (dir === undefined) return;
  const trimmed = dir.trim();
  if (trimmed.length === 0 || seen.has(trimmed)) return;
  seen.add(trimmed);
  out.push(trimmed);
}

function normalizeHomeDir(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function appendNvmBinDirs(
  add: AddDirFn,
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string | undefined,
): void {
  const nvmDir = readNonEmptyEnv(env, "NVM_DIR") ?? (homeDir !== undefined ? join(homeDir, ".nvm") : undefined);
  if (nvmDir === undefined) return;
  for (const dir of collectVersionedBinDirs(join(nvmDir, "versions", "node"), ["bin"])) {
    add(dir);
  }
}

function appendFnmBinDirs(
  add: AddDirFn,
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string | undefined,
): void {
  const fnmMultishell = readNonEmptyEnv(env, "FNM_MULTISHELL_PATH");
  if (fnmMultishell !== undefined) {
    add(resolveStableExecutableDir(join(fnmMultishell, "bin")));
  }
  const xdgDataHome = readNonEmptyEnv(env, "XDG_DATA_HOME");
  const fnmRoots = [
    readNonEmptyEnv(env, "FNM_DIR"),
    xdgDataHome !== undefined ? join(xdgDataHome, "fnm") : undefined,
    homeDir !== undefined ? join(homeDir, ".local", "share", "fnm") : undefined,
    homeDir !== undefined ? join(homeDir, "Library", "Application Support", "fnm") : undefined,
    homeDir !== undefined ? join(homeDir, ".fnm") : undefined,
  ];
  for (const fnmRoot of fnmRoots) {
    if (fnmRoot === undefined) continue;
    for (const dir of collectVersionedBinDirs(join(fnmRoot, "node-versions"), ["installation", "bin"])) {
      add(dir);
    }
  }
}

function appendVoltaAndPnpmBinDirs(
  add: AddDirFn,
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string | undefined,
): void {
  const voltaHome = readNonEmptyEnv(env, "VOLTA_HOME");
  if (voltaHome !== undefined) add(join(voltaHome, "bin"));
  if (homeDir !== undefined) add(join(homeDir, ".volta", "bin"));
  add(readNonEmptyEnv(env, "PNPM_HOME"));
  if (homeDir !== undefined) {
    add(join(homeDir, ".local", "share", "pnpm"));
    add(join(homeDir, "Library", "pnpm"));
  }
}

function appendBrewNixAndUserBinDirs(
  add: AddDirFn,
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string | undefined,
): void {
  const isolated = isIsolatedEnv(env);
  if (homeDir !== undefined) {
    add(join(homeDir, ".linuxbrew", "bin"));
    add(join(homeDir, ".nix-profile", "bin"));
  }
  if (!isolated) {
    add("/home/linuxbrew/.linuxbrew/bin");
    add("/opt/homebrew/bin");
    add("/usr/local/bin");
    add("/nix/var/nix/profiles/default/bin");
    add("/run/current-system/sw/bin");
    const userName = readNonEmptyEnv(env, "USER") ?? readNonEmptyEnv(env, "LOGNAME");
    if (userName !== undefined && /^[A-Za-z0-9._-]+$/u.test(userName)) {
      add(join("/etc/profiles/per-user", userName, "bin"));
    }
  }
  if (homeDir !== undefined) {
    add(join(homeDir, ".local", "bin"));
    add(join(homeDir, ".npm-global", "bin"));
  }
}

/**
 * Returns well-known CLI installation directories (nvm, fnm, Volta, pnpm,
 * Homebrew/Linuxbrew, Nix, and common user bin directories) without mutating state.
 * When `ORCA_ISOLATED_RUN` is set in `options.env`, system-wide directories are excluded.
 */
export function resolveWellKnownBinDirs(options?: WellKnownBinDirsOptions): readonly string[] {
  const env = options?.env ?? {};
  const homeDir = normalizeHomeDir(options?.homeDir);
  const out: string[] = [];
  const seen = new Set<string>();
  const add: AddDirFn = (dir) => {
    appendUniqueDir(out, seen, dir);
  };
  appendNvmBinDirs(add, env, homeDir);
  appendFnmBinDirs(add, env, homeDir);
  appendVoltaAndPnpmBinDirs(add, env, homeDir);
  appendBrewNixAndUserBinDirs(add, env, homeDir);
  return out;
}

function resolveConfiguredExecutable(
  configured: string,
  pathText: string | undefined,
): string | null {
  if (isAbsoluteExecutablePath(configured)) {
    return isExecutableRegularFile(configured) ? normalizeFoundExecutable(configured) : null;
  }
  const configuredOnPath = findExecutableOnPath(configured, pathText);
  return configuredOnPath !== null ? normalizeFoundExecutable(configuredOnPath) : null;
}

/**
 * Resolves an executable path using an explicit configured path first, then
 * `PATH`, and optionally well-known install directories (nvm, fnm, Volta,
 * pnpm, Homebrew/Linuxbrew, Nix). Relative hits and `fnm_multishells` bin
 * directories are normalized to stable absolute paths without dereferencing
 * executable symlinks.
 */
export function resolveExecutablePath(
  name: string,
  options?: ResolveExecutablePathOptions,
): string | null {
  const configured = options?.configuredPath?.trim();
  const pathText = options?.pathText ?? options?.env?.["PATH"];

  if (configured !== undefined && configured.length > 0) {
    const hit = resolveConfiguredExecutable(configured, pathText);
    if (hit !== null) return hit;
    if (options?.strictConfigured === true) return null;
  }

  const onPath = findExecutableOnPath(name, pathText);
  if (onPath !== null) return normalizeFoundExecutable(onPath);

  if (options?.includeWellKnownDirs !== true) return null;
  for (const dir of resolveWellKnownBinDirs(options)) {
    const candidate = join(dir, name);
    if (isExecutableRegularFile(candidate)) return normalizeFoundExecutable(candidate);
  }
  return null;
}

/**
 * Resolves `hc` honoring custom `herdr.bin` strictly (never falling back to a
 * different `hc` on `PATH` when a non-default `herdr.bin` is configured).
 */
export function resolveHcExecutablePath(options?: Omit<ResolveExecutablePathOptions, "strictConfigured">): string | null {
  const configured = options?.configuredPath?.trim();
  const isCustom = configured !== undefined && configured.length > 0 && configured !== "hc";
  return resolveExecutablePath("hc", {
    ...options,
    ...(isCustom ? { strictConfigured: true } : {}),
  });
}
