import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { basename, delimiter, isAbsolute, join, sep } from "node:path";
import {
  DEFAULT_TAILSCALE_BIN,
  MACOS_TAILSCALE_APP_BIN,
  ORCA_TAILSCALE_APP_BIN_ENV,
  ORCA_TAILSCALE_BIN_ENV,
  TAILSCALE_BE_CLI_ENV,
} from "@orca-board/host-runtime";

export type EnvMap = Readonly<Record<string, string | undefined>>;

// https://man7.org/linux/man-pages/man3/confstr.3.html
export const SYSTEM_DEFAULT_PATH_DIRS: readonly string[] = ["/usr/bin", "/bin"];
const COMMON_BIN_DIRS: readonly string[] = [
  ...SYSTEM_DEFAULT_PATH_DIRS, "/usr/local/bin", "/usr/sbin", "/sbin", "/opt/homebrew/bin", "/snap/bin", // STOPGAP(#1707)
];

interface RealProgram {
  readonly path: string;
  readonly canonical: string;
}

export interface RealProgramList {
  readonly programs: readonly RealProgram[];
  readonly cleanDirs: readonly string[];
}

export function splitPath(raw: string | undefined): readonly string[] {
  return (raw ?? "").split(delimiter).filter((dir) => dir.length > 0);
}

function rethrowUnlessFsError(err: unknown): void {
  if (!(err instanceof Error && "code" in err && typeof err.code === "string")) throw err;
}

// https://nodejs.org/api/fs.html#fsrealpathsyncnativepath-options
function canonicalPath(file: string): string {
  try {
    return realpathSync.native(file);
  } catch (err: unknown) {
    rethrowUnlessFsError(err);
    return file;
  }
}

export function isExecutableFile(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err) return false;
    throw err;
  }
  return statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
}

export function collectRealPrograms(env: EnvMap, standInRoot: string): RealProgramList {
  const cleanDirs: string[] = [];
  const found: string[] = [];
  for (const dir of new Set([...splitPath(env["PATH"]), ...COMMON_BIN_DIRS])) {
    const candidate = join(dir, DEFAULT_TAILSCALE_BIN);
    if (!dir.startsWith(`${standInRoot}${sep}`) && isExecutableFile(candidate)) found.push(candidate);
    else cleanDirs.push(dir);
  }
  for (const key of [ORCA_TAILSCALE_BIN_ENV, ORCA_TAILSCALE_APP_BIN_ENV]) {
    const value = env[key]?.trim();
    if (value !== undefined && isAbsolute(value)) found.push(value);
  }
  found.push(MACOS_TAILSCALE_APP_BIN);
  const programs = [...new Set(found)].map((path) => ({ path, canonical: canonicalPath(path) }));
  return { programs, cleanDirs };
}

export function isRealProgram(file: string, list: RealProgramList): boolean {
  const canonical = canonicalPath(file);
  const names = new Set([basename(file).toLowerCase(), basename(canonical).toLowerCase()]);
  return list.programs.some((real) =>
    real.path === file || (real.canonical === canonical && names.has(basename(real.path).toLowerCase())));
}

export function dirHoldsRealProgram(dir: string, list: RealProgramList): boolean {
  return !list.cleanDirs.includes(dir) && isRealProgram(join(dir, DEFAULT_TAILSCALE_BIN), list);
}

export function isImplicitMacosAppFallback(file: string, env: EnvMap): boolean {
  return file === MACOS_TAILSCALE_APP_BIN
    && env[TAILSCALE_BE_CLI_ENV] !== undefined
    && (env[ORCA_TAILSCALE_APP_BIN_ENV]?.trim() ?? "") === "";
}
