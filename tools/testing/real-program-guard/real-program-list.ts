// 「真的 tailscale」有哪些、某个路径算不算真的。平台、环境都从参数进，不读全局。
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

/** 环境里没有 PATH 时系统默认去找的目录（glibc 的 confstr、macOS 的 _PATH_DEFPATH 都是这两个）。 */
export const SYSTEM_DEFAULT_PATH_DIRS: readonly string[] = ["/usr/bin", "/bin"];
/** 不在开始时的 PATH 里、但测试自己拼 PATH 时常写的目录，装了 tailscale 也算真的。 */
const COMMON_BIN_DIRS: readonly string[] = [
  ...SYSTEM_DEFAULT_PATH_DIRS, "/usr/local/bin", "/usr/sbin", "/sbin", "/opt/homebrew/bin", "/snap/bin", // STOPGAP(#1707)
];

interface RealProgram {
  /** 被找到时的写法。 */
  readonly path: string;
  /** 解析过软链接的写法；文件不存在时跟 path 一样。 */
  readonly canonical: string;
}

export interface RealProgramList {
  readonly programs: readonly RealProgram[];
  /** 开始时查过、里面没有真的的目录，后面不用再查。 */
  readonly cleanDirs: readonly string[];
}

export function splitPath(raw: string | undefined): readonly string[] {
  return (raw ?? "").split(delimiter).filter((dir) => dir.length > 0);
}

/** 文件不在、没权限、路径不合法，都算「这里没有能执行的它」；不是系统报的错照抛。 */
function rethrowUnlessFsError(err: unknown): void {
  if (!(err instanceof Error && "code" in err && typeof err.code === "string")) throw err;
}

/** realpathSync.native 在不分大小写的文件系统上也会还原成磁盘上的写法。 */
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

/** 必须在 PATH 被改之前调用。standInRoot 下面的是外层 vitest 传进来的常驻替身，不算真的。 */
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

/**
 * 这个文件是不是真的。软链接解析后再比；同时要求名字对得上，
 * 免得真的只是个多用途程序的链接（snap 之类）时，把那个程序的别的用途也拦了。
 */
export function isRealProgram(file: string, list: RealProgramList): boolean {
  const canonical = canonicalPath(file);
  const names = new Set([basename(file).toLowerCase(), basename(canonical).toLowerCase()]);
  return list.programs.some((real) =>
    real.path === file || (real.canonical === canonical && names.has(basename(real.path).toLowerCase())));
}

export function dirHoldsRealProgram(dir: string, list: RealProgramList): boolean {
  return !list.cleanDirs.includes(dir) && isRealProgram(join(dir, DEFAULT_TAILSCALE_BIN), list);
}

/**
 * 产品代码在测试进程里自己退到 macOS 应用那个固定路径：环境里没指过应用在哪，程序又正是那个固定路径。
 * TAILSCALE_BE_CLI 是产品代码叫 tailscale 时才加的，测试直接起应用不会带。
 */
export function isImplicitMacosAppFallback(file: string, env: EnvMap): boolean {
  return file === MACOS_TAILSCALE_APP_BIN
    && env[TAILSCALE_BE_CLI_ENV] !== undefined
    && (env[ORCA_TAILSCALE_APP_BIN_ENV]?.trim() ?? "") === "";
}
