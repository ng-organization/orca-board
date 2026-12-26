import fs from "node:fs";
import { beginCreate, recordCreated, voidFailed, type PendingEntry } from "./temp-ledger-recorder.ts";

type Callable = (this: unknown, ...args: unknown[]) => unknown;
type BeginArgs = (args: readonly unknown[]) => PendingEntry[];

const { O_CREAT } = fs.constants;
const { rmdirSync } = fs;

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

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function recordMade(result: unknown): void {
  const made: unknown = typeof result === "object" && result !== null && "path" in result ? result.path : result;
  try {
    recordCreated(made);
  } catch (ledgerErr: unknown) {
    if (typeof made === "string" || Buffer.isBuffer(made)) takeBack(made, ledgerErr);
    throw ledgerErr;
  }
}

function takeBack(dir: string | Buffer, ledgerErr: unknown): void {
  try {
    rmdirSync(dir);
  } catch (removeErr: unknown) {
    throw new AggregateError(
      [ledgerErr, removeErr],
      `${messageOf(ledgerErr)}; the directory just made could not be removed either: ${messageOf(removeErr)}`,
      { cause: removeErr },
    );
  }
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
