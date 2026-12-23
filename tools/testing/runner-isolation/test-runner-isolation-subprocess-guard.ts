import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import { patchSubprocessIsolationEnv } from "@orca-board/host-runtime";
import { withDocsGuardPreload } from "./test-runner-isolation-docs-guard.ts";

export interface SubprocessIsolationState {
  markerValue: string;
  fallbackRuntimeDir: string;
  dbusSessionBusAddress: string;
  fallbackTmpDir?: string;
  shortSocketDir?: string;
  nodeCompileCacheDir?: string;
  realRuntimeDirs: readonly string[];
}

const STATE_KEY = Symbol.for("orca-board.test-runner-isolation.subprocess-state");
const INSTALLED_KEY = Symbol.for("orca-board.test-runner-isolation.subprocess-guard");

type AnyFn = (...args: unknown[]) => unknown;
type ArgsTransformer = (args: readonly unknown[], state: SubprocessIsolationState) => unknown[];

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toStringEnvMap(raw: Record<string, unknown>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string" || value === undefined) {
      out[key] = value;
    } else if (typeof value === "number" || typeof value === "boolean") {
      out[key] = String(value);
    }
  }
  return out;
}

function patchOptions(
  rawOptions: unknown,
  state: SubprocessIsolationState,
): Record<string, unknown> {
  const patchOpts = {
    markerValue: state.markerValue,
    fallbackRuntimeDir: state.fallbackRuntimeDir,
    dbusSessionBusAddress: state.dbusSessionBusAddress,
    ...(state.fallbackTmpDir !== undefined ? { fallbackTmpDir: state.fallbackTmpDir } : {}),
    ...(state.shortSocketDir !== undefined ? { shortSocketDir: state.shortSocketDir } : {}),
    ...(state.nodeCompileCacheDir !== undefined
      ? { nodeCompileCacheDir: state.nodeCompileCacheDir }
      : {}),
    realRuntimeDirs: state.realRuntimeDirs,
  };
  if (!isRecordObject(rawOptions)) {
    return { env: withDocsGuardPreload(patchSubprocessIsolationEnv(undefined, patchOpts)) };
  }
  const rawEnv = rawOptions["env"];
  const inputEnv = isRecordObject(rawEnv) ? toStringEnvMap(rawEnv) : undefined;
  return {
    ...rawOptions,
    env: withDocsGuardPreload(patchSubprocessIsolationEnv(inputEnv, patchOpts)),
  };
}

function transformSpawnLikeArgs(
  args: readonly unknown[],
  state: SubprocessIsolationState,
): unknown[] {
  if (args.length <= 1) {
    return [args[0], patchOptions(undefined, state)];
  }
  if (args.length === 2) {
    return Array.isArray(args[1])
      ? [args[0], args[1], patchOptions(undefined, state)]
      : [args[0], patchOptions(args[1], state)];
  }
  return [args[0], args[1], patchOptions(args[2], state), ...args.slice(3)];
}

function transformExecSyncArgs(
  args: readonly unknown[],
  state: SubprocessIsolationState,
): unknown[] {
  return [args[0], patchOptions(args[1], state)];
}

function transformExecArgs(
  args: readonly unknown[],
  state: SubprocessIsolationState,
): unknown[] {
  if (typeof args[1] === "function") {
    return [args[0], patchOptions(undefined, state), args[1]];
  }
  if (args.length >= 3) {
    return [args[0], patchOptions(args[1], state), ...args.slice(2)];
  }
  return [args[0], patchOptions(args[1], state)];
}

function transformExecFileArgs(
  args: readonly unknown[],
  state: SubprocessIsolationState,
): unknown[] {
  const second = args[1];
  if (typeof second === "function") {
    return [args[0], [], patchOptions(undefined, state), second];
  }
  if (Array.isArray(second)) {
    if (typeof args[2] === "function") {
      return [args[0], second, patchOptions(undefined, state), args[2]];
    }
    return args.length >= 4
      ? [args[0], second, patchOptions(args[2], state), ...args.slice(3)]
      : [args[0], second, patchOptions(args[2], state)];
  }
  if (typeof args[2] === "function") {
    return [args[0], [], patchOptions(second, state), args[2]];
  }
  return args.length >= 4
    ? [args[0], [], patchOptions(second, state), ...args.slice(3)]
    : [args[0], [], patchOptions(second, state)];
}

function getCurrentState(): SubprocessIsolationState {
  const stored: unknown = Reflect.get(globalThis, STATE_KEY);
  if (!isRecordObject(stored)) {
    throw new Error("Subprocess isolation state has not been initialized.");
  }
  const markerValue = stored["markerValue"];
  const fallbackRuntimeDir = stored["fallbackRuntimeDir"];
  const dbusSessionBusAddress = stored["dbusSessionBusAddress"];
  const realRuntimeDirs = stored["realRuntimeDirs"];
  if (
    typeof markerValue !== "string" ||
    typeof fallbackRuntimeDir !== "string" ||
    typeof dbusSessionBusAddress !== "string" ||
    !Array.isArray(realRuntimeDirs)
  ) {
    throw new Error("Subprocess isolation state is invalid.");
  }
  const fallbackTmpDir = stored["fallbackTmpDir"];
  const shortSocketDir = stored["shortSocketDir"];
  const nodeCompileCacheDir = stored["nodeCompileCacheDir"];
  return {
    markerValue,
    fallbackRuntimeDir,
    dbusSessionBusAddress,
    ...(typeof fallbackTmpDir === "string" ? { fallbackTmpDir } : {}),
    ...(typeof shortSocketDir === "string" ? { shortSocketDir } : {}),
    ...(typeof nodeCompileCacheDir === "string" ? { nodeCompileCacheDir } : {}),
    realRuntimeDirs: realRuntimeDirs.filter((item): item is string => typeof item === "string"),
  };
}

function attachPromisifyCustom(wrappedFn: AnyFn): void {
  Object.defineProperty(wrappedFn, promisify.custom, {
    configurable: true,
    value: (...args: unknown[]): Promise<{ readonly stdout: unknown; readonly stderr: unknown }> => {
      let child: unknown;
      const promise = new Promise<{ readonly stdout: unknown; readonly stderr: unknown }>(
        (resolvePromise, rejectPromise) => {
          const cb = (err: unknown, stdout: unknown, stderr: unknown): void => {
            if (err !== null && err !== undefined) {
              if (err instanceof Error) {
                Object.assign(err, { stdout, stderr });
                rejectPromise(err);
              } else {
                rejectPromise(new Error(typeof err === "string" ? err : "child_process error"));
              }
              return;
            }
            resolvePromise({ stdout, stderr });
          };
          child = wrappedFn(...args, cb);
        },
      );
      if (child !== undefined) {
        return Object.defineProperty(promise, "child", { value: child, enumerable: true });
      }
      return promise;
    },
  });
}

function wrapMethod(
  methodName: "spawn" | "spawnSync" | "exec" | "execSync" | "execFile" | "execFileSync" | "fork",
  transform: ArgsTransformer,
  withPromisifyCustom: boolean,
): void {
  const original: unknown = Reflect.get(childProcess, methodName);
  if (typeof original !== "function") {
    throw new Error(`Expected child_process.${methodName} to be a function.`);
  }
  const wrapped: AnyFn = function patchedChildProcessMethod(
    this: unknown,
    ...args: unknown[]
  ): unknown {
    const nextArgs = transform(args, getCurrentState());
    const result: unknown = Reflect.apply(original, this ?? childProcess, nextArgs);
    return result;
  };
  if (withPromisifyCustom) {
    attachPromisifyCustom(wrapped);
  }
  Object.defineProperty(childProcess, methodName, {
    configurable: true,
    writable: true,
    enumerable: true,
    value: wrapped,
  });
}

export function installSubprocessIsolationGuard(state: SubprocessIsolationState): void {
  Reflect.set(globalThis, STATE_KEY, state);
  if (Reflect.get(globalThis, INSTALLED_KEY) === true) {
    return;
  }
  wrapMethod("spawn", transformSpawnLikeArgs, false);
  wrapMethod("spawnSync", transformSpawnLikeArgs, false);
  wrapMethod("exec", transformExecArgs, true);
  wrapMethod("execSync", transformExecSyncArgs, false);
  wrapMethod("execFile", transformExecFileArgs, true);
  wrapMethod("execFileSync", transformSpawnLikeArgs, false);
  wrapMethod("fork", transformSpawnLikeArgs, false);
  syncBuiltinESMExports();
  Reflect.set(globalThis, INSTALLED_KEY, true);
}
