import { readdirSync } from "node:fs";
import { join } from "node:path";
import { findExecutableOnPath, isExecutableRegularFile } from "../files/atomic-fs.ts";
import { readNonEmptyEnv } from "./data-locations.ts";

export interface WellKnownBinDirsOptions {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly homeDir?: string | undefined;
}

export interface ResolveExecutablePathOptions extends WellKnownBinDirsOptions {
  readonly configuredPath?: string | undefined;
  readonly pathText?: string | undefined;
  readonly includeWellKnownDirs?: boolean | undefined;
}

type AddDirFn = (dir: string | undefined) => void;

function isAbsoluteExecutablePath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value);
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
  if (fnmMultishell !== undefined) add(join(fnmMultishell, "bin"));
  const fnmRoots = [
    readNonEmptyEnv(env, "FNM_DIR"),
    homeDir !== undefined ? join(homeDir, ".local", "share", "fnm") : undefined,
    homeDir !== undefined ? join(homeDir, "Library", "Application Support", "fnm") : undefined,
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
  add("/home/linuxbrew/.linuxbrew/bin");
  if (homeDir !== undefined) add(join(homeDir, ".linuxbrew", "bin"));
  add("/opt/homebrew/bin");
  add("/usr/local/bin");
  if (homeDir !== undefined) add(join(homeDir, ".nix-profile", "bin"));
  add("/nix/var/nix/profiles/default/bin");
  add("/run/current-system/sw/bin");
  const userName = readNonEmptyEnv(env, "USER") ?? readNonEmptyEnv(env, "LOGNAME");
  if (userName !== undefined && /^[A-Za-z0-9._-]+$/u.test(userName)) {
    add(join("/etc/profiles/per-user", userName, "bin"));
  }
  if (homeDir !== undefined) {
    add(join(homeDir, ".local", "bin"));
    add(join(homeDir, ".npm-global", "bin"));
  }
}

/**
 * Returns well-known CLI installation directories (nvm, fnm, Volta, pnpm,
 * Homebrew/Linuxbrew, Nix, and common user bin directories) without mutating state.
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

/**
 * Resolves an executable path using an explicit configured path first, then
 * `PATH`, and optionally well-known install directories (nvm, fnm, Volta,
 * pnpm, Homebrew/Linuxbrew, Nix).
 */
export function resolveExecutablePath(
  name: string,
  options?: ResolveExecutablePathOptions,
): string | null {
  const configured = options?.configuredPath?.trim();
  const pathText = options?.pathText ?? options?.env?.["PATH"];

  if (configured !== undefined && configured.length > 0) {
    if (isAbsoluteExecutablePath(configured)) {
      return isExecutableRegularFile(configured) ? configured : null;
    }
    const configuredOnPath = findExecutableOnPath(configured, pathText);
    if (configuredOnPath !== null) return configuredOnPath;
  }

  const onPath = findExecutableOnPath(name, pathText);
  if (onPath !== null) return onPath;

  if (options?.includeWellKnownDirs !== true) return null;
  for (const dir of resolveWellKnownBinDirs(options)) {
    const candidate = join(dir, name);
    if (isExecutableRegularFile(candidate)) return candidate;
  }
  return null;
}
