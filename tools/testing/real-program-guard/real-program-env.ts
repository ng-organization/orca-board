// 环境怎么改：PATH 里在真的前面插替身，两个 ORCA_TAILSCALE_* 变量不许指到真的。
import { delimiter, isAbsolute, join } from "node:path";
import { DEFAULT_TAILSCALE_BIN, ORCA_TAILSCALE_APP_BIN_ENV, ORCA_TAILSCALE_BIN_ENV } from "@orca-board/host-runtime";
import {
  SYSTEM_DEFAULT_PATH_DIRS,
  dirHoldsRealProgram,
  isRealProgram,
  splitPath,
  type EnvMap,
  type RealProgramList,
} from "./real-program-list.ts";
import type { StandIns } from "./real-program-stand-ins.ts";

export interface RealProgramGuardContext {
  readonly list: RealProgramList;
  readonly standIns: StandIns;
  /** 拿一个「被叫到就记违规」的替身目录，touchedPath 是它替下的真的。 */
  readonly touchDirFor: (touchedPath: string) => string;
}

function guardPath(raw: string | undefined, ctx: RealProgramGuardContext): string {
  const { quietDir, notFoundDir } = ctx.standIns;
  if (raw === undefined) return [quietDir, notFoundDir, ...SYSTEM_DEFAULT_PATH_DIRS].join(delimiter);
  const dirs = raw.split(delimiter);
  const real = dirs.findIndex((dir) => dir.length > 0 && dirHoldsRealProgram(dir, ctx.list));
  if (real < 0) return raw;
  const before = dirs.slice(0, real);
  if (before.includes(notFoundDir)) return raw;
  // 记违规的替身在运行目录里，会先没；后面垫上常驻的，没了以后也只当没装。
  const standIns = before.includes(quietDir)
    ? [notFoundDir]
    : [ctx.touchDirFor(join(dirs[real] ?? "", DEFAULT_TAILSCALE_BIN)), quietDir, notFoundDir];
  return dirs.toSpliced(real, 0, ...standIns).join(delimiter);
}

/** 起子进程用的环境。不用改时原样返回同一个对象。 */
export function guardChildEnv(env: EnvMap, ctx: RealProgramGuardContext): EnvMap {
  const changes: Record<string, string> = {};
  const path = guardPath(env["PATH"], ctx);
  if (path !== env["PATH"]) changes["PATH"] = path;
  for (const key of [ORCA_TAILSCALE_BIN_ENV, ORCA_TAILSCALE_APP_BIN_ENV]) {
    const value = env[key]?.trim() ?? "";
    if (isAbsolute(value) && isRealProgram(value, ctx.list)) {
      changes[key] = join(ctx.touchDirFor(value), DEFAULT_TAILSCALE_BIN);
    } else if (value.length === 0 && key === ORCA_TAILSCALE_APP_BIN_ENV) {
      changes[key] = ctx.standIns.missingAppBin;
    }
  }
  return Object.keys(changes).length === 0 ? env : { ...env, ...changes };
}

/** 测试进程自己的环境：替身排在第一个真的之前，没有真的就排最后。重复调用不会重复插。 */
export function applyGuardToProcessEnv(env: Record<string, string | undefined>, ctx: Omit<RealProgramGuardContext, "touchDirFor">): void {
  const { quietDir, notFoundDir, missingAppBin } = ctx.standIns;
  // 先拿掉再插：嵌套的 vitest 会从外层继承到同一份替身，位置却在自己那几个真的后面。
  const dirs = splitPath(env["PATH"]).filter((dir) => dir !== quietDir && dir !== notFoundDir);
  const real = dirs.findIndex((dir) => dirHoldsRealProgram(dir, ctx.list));
  env["PATH"] = dirs.toSpliced(real < 0 ? dirs.length : real, 0, quietDir, notFoundDir).join(delimiter);
  const explicit = env[ORCA_TAILSCALE_BIN_ENV]?.trim() ?? "";
  if (isAbsolute(explicit) && isRealProgram(explicit, ctx.list)) Reflect.deleteProperty(env, ORCA_TAILSCALE_BIN_ENV);
  env[ORCA_TAILSCALE_APP_BIN_ENV] = missingAppBin;
}
