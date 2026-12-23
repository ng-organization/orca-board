// 测试进程这一半：包住 child_process（包在 runner-isolation 那层外面），当场拦、落盘、afterEach 报。
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import { guardCall, touchedPathMessage, type ChildProcessMethod } from "./real-program-call.ts";
import type { RealProgramGuardContext } from "./real-program-env.ts";
import type { RealProgramList } from "./real-program-list.ts";
import { blockedError, createTouchDir, wasTouched, writeViolation, type StandIns } from "./real-program-stand-ins.ts";

const INSTALLED_KEY = Symbol.for("orca-board.real-program-guard.reporter");
const VITEST_WORKER_KEY = "__vitest_worker__";
const METHODS: readonly ChildProcessMethod[] = ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"];

function readString(holder: unknown, key: string): string {
  const value: unknown = typeof holder === "object" && holder !== null ? Reflect.get(holder, key) : undefined;
  return typeof value === "string" ? value : "";
}

function currentTestLocation(): string {
  const worker: unknown = Reflect.get(globalThis, VITEST_WORKER_KEY);
  const current: unknown = typeof worker === "object" && worker !== null ? Reflect.get(worker, "current") : undefined;
  const [file, name] = [readString(worker, "filepath"), readString(current, "name")];
  return name.length > 0 ? `${file} > ${name}` : file;
}

export class RealProgramReporter {
  readonly #standIns: StandIns;
  readonly #locate: () => string;
  /** 还没报过的违规。 */
  readonly #pending = new Set<string>();
  /** 报错文字 → 替身目录；同一条测试碰同一个路径只放一个。 */
  readonly #touchDirs = new Map<string, string>();

  constructor(standIns: StandIns, locate: () => string) {
    this.#standIns = standIns;
    this.#locate = locate;
  }

  readonly touchDirFor = (touchedPath: string): string => {
    const message = touchedPathMessage(touchedPath, this.#locate());
    const known = this.#touchDirs.get(message);
    if (known !== undefined) return known;
    const dir = createTouchDir(this.#standIns, message);
    this.#touchDirs.set(message, dir);
    return dir;
  };

  readonly block = (touchedPath: string): Error => {
    const message = touchedPathMessage(touchedPath, this.#locate());
    if (!this.#pending.has(message)) {
      this.#pending.add(message);
      writeViolation(this.#standIns, message);
    }
    return blockedError([message]);
  };

  /** 磁盘上的记录不删：收尾那次核对还要看。 */
  readonly flush = (): void => {
    const messages = [...this.#pending];
    this.#pending.clear();
    for (const [message, dir] of this.#touchDirs) {
      if (!wasTouched(dir)) continue;
      messages.push(message);
      this.#touchDirs.delete(message);
    }
    if (messages.length > 0) throw blockedError(messages);
  };
}

type AnyFunction = (...args: readonly unknown[]) => unknown;

function isFunction(value: unknown): value is AnyFunction {
  return typeof value === "function";
}

function wrapMethod(method: ChildProcessMethod, ctx: RealProgramGuardContext, block: (path: string) => Error): void {
  const original: unknown = Reflect.get(childProcess, method);
  if (!isFunction(original)) throw new Error(`Expected child_process.${method} to be a function.`);
  const guarded = (args: readonly unknown[]): readonly unknown[] => {
    const call = guardCall(method, args, ctx);
    if (call.blockedPath !== null) throw block(call.blockedPath);
    return call.args;
  };
  const wrapped = function guardedChildProcessMethod(this: unknown, ...args: readonly unknown[]): unknown {
    return Reflect.apply(original, this ?? childProcess, guarded(args));
  };
  // exec、execFile 的 promisify 写法走里层自己那份，返回值上的 child 才不会丢。
  const promisified: unknown = Reflect.get(original, promisify.custom);
  if (isFunction(promisified)) {
    Object.defineProperty(wrapped, promisify.custom, {
      configurable: true,
      value: (...args: readonly unknown[]): unknown => {
        try {
          return promisified(...guarded(args));
        } catch (err: unknown) {
          return Promise.reject(err instanceof Error ? err : new Error(String(err)));
        }
      },
    });
  }
  Object.defineProperty(childProcess, method, { configurable: true, writable: true, enumerable: true, value: wrapped });
}

/** 每个测试进程只装一次；同一进程里再来的测试文件拿到同一个。 */
export function installRealProgramGuard(list: RealProgramList, standIns: StandIns): RealProgramReporter {
  const holder: typeof globalThis & { [INSTALLED_KEY]?: RealProgramReporter } = globalThis;
  const existing = holder[INSTALLED_KEY];
  if (existing !== undefined) return existing;
  const reporter = new RealProgramReporter(standIns, currentTestLocation);
  const ctx: RealProgramGuardContext = { list, standIns, touchDirFor: reporter.touchDirFor };
  for (const method of METHODS) wrapMethod(method, ctx, reporter.block);
  syncBuiltinESMExports();
  holder[INSTALLED_KEY] = reporter;
  return reporter;
}
