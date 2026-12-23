// 每次运行一次：趁 PATH 没被改，记下哪些是真的，造好替身，收尾时核对。
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { ORCA_TAILSCALE_APP_BIN_ENV } from "@orca-board/host-runtime";
import type { ProvidedContext } from "vitest";
import { resolveDefaultCompileCacheDir } from "../temp-cleanup/temp-cleanup-config.ts";
import { collectRealPrograms, type RealProgramList } from "./real-program-list.ts";
import { assertNoRealProgramTouches, createStandIns, type StandIns } from "./real-program-stand-ins.ts";

const ACTIVE_KEY = Symbol.for("orca-board.real-program-guard.active-run");

export interface ProvidedRealProgramGuard {
  readonly list: RealProgramList;
  readonly standIns: StandIns;
}

declare module "vitest" {
  export interface ProvidedContext {
    readonly realProgramGuard: ProvidedRealProgramGuard;
  }
}

export interface RealProgramGuardProjectLike {
  readonly vitest: { readonly onClose: (fn: () => Promise<void>) => void };
  readonly provide: (key: "realProgramGuard", value: ProvidedContext["realProgramGuard"]) => void;
}

/**
 * 常驻替身的目录，跟编译缓存并排。环境传空的：隔离那一步已经把 HOME、XDG 换成临时目录，
 * 不看环境就会按系统登记的主目录来算，不会落进一个待会儿要删的地方。
 */
function persistentStandInDir(): string {
  return join(dirname(resolveDefaultCompileCacheDir({})), "orca-board-test-stand-ins");
}

export function prepareRealProgramGuard(
  env: Readonly<Record<string, string | undefined>>,
  runDir: string,
  persistentDir: string,
): ProvidedRealProgramGuard {
  const found = collectRealPrograms(env, persistentDir);
  const standIns = createStandIns(runDir, persistentDir);
  const recorder = { path: standIns.recorderBin, canonical: standIns.recorderBin };
  return { list: { ...found, programs: [recorder, ...found.programs] }, standIns };
}

/**
 * 把留记录的假程序摆到真的会被找到的位置，测试进程照着继承。
 * 放在这里而不是测试进程的 setup 里：setup 那一半整个失效时，它仍然在，收尾才查得出来。回一个还原的函数。
 */
function plantRecorder(env: Record<string, string | undefined>, { recorderDir, recorderBin }: StandIns): () => void {
  const saved = { PATH: env["PATH"], [ORCA_TAILSCALE_APP_BIN_ENV]: env[ORCA_TAILSCALE_APP_BIN_ENV] };
  env["PATH"] = [recorderDir, ...(saved.PATH === undefined ? [] : [saved.PATH])].join(delimiter);
  env[ORCA_TAILSCALE_APP_BIN_ENV] = recorderBin;
  return () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) Reflect.deleteProperty(env, key);
      else env[key] = value;
    }
  };
}

/** 根和 e2e 各接一次；一次运行只造一份，第二次来的拿同一份。 */
export default function setupRealProgramGuard(project: RealProgramGuardProjectLike): void {
  const holder: typeof globalThis & { [ACTIVE_KEY]?: ProvidedRealProgramGuard } = globalThis;
  const existing = holder[ACTIVE_KEY];
  // 隔离那一步先跑，这时 tmpdir() 已经在本次运行自己的目录里，跟着它一起清掉。
  const guard = existing ?? prepareRealProgramGuard(process.env, tmpdir(), persistentStandInDir());
  project.provide("realProgramGuard", guard);
  if (existing !== undefined) return;
  holder[ACTIVE_KEY] = guard;
  const restoreEnv = plantRecorder(process.env, guard.standIns);
  project.vitest.onClose(async () => {
    Reflect.deleteProperty(globalThis, ACTIVE_KEY);
    restoreEnv();
    assertNoRealProgramTouches(guard.standIns);
    await Promise.resolve();
  });
}
