import fs from "node:fs";
import { beginCreate, recordCreated, voidFailed, type PendingEntry } from "./temp-ledger-recorder.ts";

// 挂在 node:fs 上：同步、回调、promise 三种写法里，凡能冒出新条目的都先记账。
// 跟共用目录无关的调用原样转给原函数，返回值和报错都不变。
type Callable = (this: unknown, ...args: unknown[]) => unknown;
type BeginArgs = (args: readonly unknown[]) => PendingEntry[];

const { O_CREAT } = fs.constants;

function opensForCreate(flags: unknown): boolean {
  if (typeof flags === "number") return (flags & O_CREAT) !== 0;
  return typeof flags === "string" && /[wa]/u.test(flags);
}

const CREATORS: Readonly<Record<string, BeginArgs>> = {
  mkdir: (args) => beginCreate(args[0]),
  writeFile: (args) => beginCreate(args[0]),
  appendFile: (args) => beginCreate(args[0]),
  open: (args) => (opensForCreate(args[1]) ? beginCreate(args[0]) : []),
  copyFile: (args) => beginCreate(args[1]),
  cp: (args) => beginCreate(args[1]),
  link: (args) => beginCreate(args[1]),
  symlink: (args) => beginCreate(args[1]),
  rename: (args) => beginCreate(args[1], true),
};

export function isCallable(value: unknown): value is Callable {
  return typeof value === "function";
}

/** 换掉 owner[name]，名字、参数个数、附带属性都照原函数。 */
export function replaceMethod(owner: object, name: string, wrap: (original: Callable) => Callable): void {
  const original: unknown = Reflect.get(owner, name);
  const descriptor = Object.getOwnPropertyDescriptor(owner, name);
  if (!isCallable(original) || descriptor === undefined) return;
  const wrapped = wrap(original);
  Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(original));
  Object.defineProperty(owner, name, { ...descriptor, value: wrapped });
}

export function runRecorded(pending: readonly PendingEntry[], run: () => unknown): unknown {
  try {
    return run();
  } catch (err: unknown) {
    voidFailed(pending, err);
    throw err;
  }
}

async function awaitRecorded(pending: readonly PendingEntry[], run: () => unknown): Promise<unknown> {
  try {
    return await run();
  } catch (err: unknown) {
    voidFailed(pending, err);
    throw err;
  }
}

/** 把最后那个回调换成先处理账、再照原样回调；账出错就当这次调用出错交给回调。 */
function withCallback(args: readonly unknown[], settle: (err: unknown, result: unknown) => void): unknown[] {
  const index = args.findLastIndex((arg) => isCallable(arg));
  const callback = args[index];
  if (!isCallable(callback)) return [...args];
  const next = [...args];
  next[index] = function recordedCallback(this: unknown, ...results: unknown[]): unknown {
    try {
      settle(results[0], results[1]);
    } catch (ledgerErr: unknown) {
      return Reflect.apply(callback, this, [ledgerErr]);
    }
    return Reflect.apply(callback, this, results);
  };
  return next;
}

function hookCreator(name: string, begin: BeginArgs): void {
  replaceMethod(fs, `${name}Sync`, (original) => function recordedSync(...args) {
    return runRecorded(begin(args), () => Reflect.apply(original, this, args));
  });
  replaceMethod(fs, name, (original) => function recordedCallbackStyle(...args) {
    const pending = begin(args);
    if (pending.length === 0) return Reflect.apply(original, this, args);
    const next = withCallback(args, (err) => {
      if (err !== null && err !== undefined) voidFailed(pending, err);
    });
    return runRecorded(pending, () => Reflect.apply(original, this, next));
  });
  replaceMethod(fs.promises, name, (original) => function recordedPromise(...args) {
    let pending: PendingEntry[];
    try {
      pending = begin(args);
    } catch (err: unknown) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
    return pending.length === 0
      ? Reflect.apply(original, this, args)
      : awaitRecorded(pending, () => Reflect.apply(original, this, args));
  });
}

/** mkdtemp 返回路径，mkdtempDisposable 返回带 path 的对象。 */
function recordMade(result: unknown): void {
  recordCreated(typeof result === "object" && result !== null && "path" in result ? result.path : result);
}

function hookMkdtemp(): void {
  for (const name of ["mkdtempSync", "mkdtempDisposableSync"]) {
    replaceMethod(fs, name, (original) => function recordedMkdtempSync(...args) {
      const made: unknown = Reflect.apply(original, this, args);
      recordMade(made);
      return made;
    });
  }
  replaceMethod(fs, "mkdtemp", (original) => function recordedMkdtemp(...args) {
    return Reflect.apply(original, this, withCallback(args, (err, made) => {
      if (err === null || err === undefined) recordMade(made);
    }));
  });
  for (const name of ["mkdtemp", "mkdtempDisposable"]) {
    replaceMethod(fs.promises, name, (original) => async function recordedMkdtempPromise(...args) {
      const made: unknown = await Reflect.apply(original, this, args);
      recordMade(made);
      return made;
    });
  }
}

export function installFsHooks(): void {
  for (const [name, begin] of Object.entries(CREATORS)) hookCreator(name, begin);
  hookMkdtemp();
}
