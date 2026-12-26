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

export default function setupRealProgramGuard(project: RealProgramGuardProjectLike): void {
  const holder: typeof globalThis & { [ACTIVE_KEY]?: ProvidedRealProgramGuard } = globalThis;
  const existing = holder[ACTIVE_KEY];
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
