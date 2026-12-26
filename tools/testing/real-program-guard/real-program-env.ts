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
  const standIns = before.includes(quietDir)
    ? [notFoundDir]
    : [ctx.touchDirFor(join(dirs[real] ?? "", DEFAULT_TAILSCALE_BIN)), quietDir, notFoundDir];
  return dirs.toSpliced(real, 0, ...standIns).join(delimiter);
}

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

export function applyGuardToProcessEnv(env: Record<string, string | undefined>, ctx: Omit<RealProgramGuardContext, "touchDirFor">): void {
  const { quietDir, notFoundDir, missingAppBin } = ctx.standIns;
  const dirs = splitPath(env["PATH"]).filter((dir) => dir !== quietDir && dir !== notFoundDir);
  const real = dirs.findIndex((dir) => dirHoldsRealProgram(dir, ctx.list));
  env["PATH"] = dirs.toSpliced(real < 0 ? dirs.length : real, 0, quietDir, notFoundDir).join(delimiter);
  const explicit = env[ORCA_TAILSCALE_BIN_ENV]?.trim() ?? "";
  if (isAbsolute(explicit) && isRealProgram(explicit, ctx.list)) Reflect.deleteProperty(env, ORCA_TAILSCALE_BIN_ENV);
  env[ORCA_TAILSCALE_APP_BIN_ENV] = missingAppBin;
}
