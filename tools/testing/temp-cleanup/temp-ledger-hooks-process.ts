import childProcess from "node:child_process";
import net from "node:net";
import { basename, join } from "node:path";
import { isCallable, replaceMethod, runRecorded } from "./temp-ledger-hooks-fs.ts";
import { TEMP_LEDGER_ENV, beginCreate, encodeRuns, entryExists, recorderState, voidFailed } from "./temp-ledger-recorder.ts";

const NODE_OPTIONS_ENV = "NODE_OPTIONS";
const PRELOAD_PATH = join(import.meta.dirname, "temp-ledger.ts");
const ABSOLUTE_PATH_IN_TEXT = /(?<![\w.~$}/-])\/[^\s'"`;&|<>()]+/gu;
const QUOTED_ABSOLUTE_PATH = /'(\/[^']+)'|"(\/[^"]+)"/gu;
const OPTION_WITH_PATH = /^--?[\w-]+=(\/.+)$/u;
const NOT_LITERAL = /[*?[\]{}$`\\]/u;

function preloadOption(): string {
  const option = `--require=${PRELOAD_PATH}`;
  return /[\s"\\]/u.test(option) ? `"${option.replaceAll(/["\\]/gu, "\\$&")}"` : option;
}

export function ledgerEnvChanges(read: (key: string) => string | undefined): Record<string, string> {
  const { runs } = recorderState();
  if (runs.length === 0) return {};
  const changes: Record<string, string> = {};
  const options = read(NODE_OPTIONS_ENV)?.trim() ?? "";
  if (!options.includes(PRELOAD_PATH)) {
    changes[NODE_OPTIONS_ENV] = options === "" ? preloadOption() : `${options} ${preloadOption()}`;
  }
  const encoded = encodeRuns(runs);
  if (read(TEMP_LEDGER_ENV) !== encoded) changes[TEMP_LEDGER_ENV] = encoded;
  return changes;
}

export function literalPathsIn(argument: string): string[] {
  const found = [...argument.matchAll(ABSOLUTE_PATH_IN_TEXT)].map((match) => match[0]);
  for (const match of argument.matchAll(QUOTED_ABSOLUTE_PATH)) found.push(match[1] ?? match[2] ?? "");
  if (argument.startsWith("/")) found.push(argument);
  const optionValue = OPTION_WITH_PATH.exec(argument)?.[1];
  if (optionValue !== undefined) found.push(optionValue);
  return [...new Set(found)].filter((path) => path !== "" && !NOT_LITERAL.test(path));
}

function isNodeProgram(file: string): boolean {
  return file === process.execPath || /^node(?:\.exe)?$/u.test(basename(file));
}

function recordCommand(file: unknown, args: unknown): void {
  if (recorderState().runs.length === 0 || typeof file !== "string" || isNodeProgram(file)) return;
  const texts = Array.isArray(args) ? args.filter((arg) => typeof arg === "string") : [];
  for (const path of [file, ...texts].flatMap(literalPathsIn)) beginCreate(path);
}

function patchEnvPairs(pairs: readonly unknown[]): unknown[] {
  const texts = pairs.filter((pair) => typeof pair === "string");
  const changes = ledgerEnvChanges((key) => texts.findLast((pair) => pair.startsWith(`${key}=`))?.slice(key.length + 1));
  const kept = pairs.filter((pair) => typeof pair !== "string" || !Object.keys(changes).some((key) => pair.startsWith(`${key}=`)));
  return [...kept, ...Object.entries(changes).map(([key, value]) => `${key}=${value}`)];
}

function patchSyncOptions(raw: unknown): unknown {
  const options: object = typeof raw === "object" && raw !== null ? raw : {};
  const given: unknown = Reflect.get(options, "env");
  const env: object = typeof given === "object" && given !== null ? given : process.env;
  const changes = ledgerEnvChanges((key) => {
    const value: unknown = Reflect.get(env, key);
    return typeof value === "string" ? value : undefined;
  });
  return Object.keys(changes).length === 0 ? raw : { ...options, env: { ...env, ...changes } };
}

function hookSyncSpawn(name: string, takesArgs: boolean): void {
  replaceMethod(childProcess, name, (original) => function recordedSpawnSync(...args) {
    const hasArgs = takesArgs && (Array.isArray(args[1]) || args.length > 2);
    recordCommand(args[0], hasArgs ? args[1] : []);
    const next = [...args];
    const optionsIndex = hasArgs ? 2 : 1;
    const patched = patchSyncOptions(args[optionsIndex]);
    if (patched !== args[optionsIndex]) next[optionsIndex] = patched;
    return Reflect.apply(original, this, next);
  });
}

function hookChildProcess(): void {
  replaceMethod(childProcess.ChildProcess.prototype, "spawn", (original) => function recordedSpawn(...args) {
    const [options, ...rest] = args;
    if (recorderState().runs.length === 0 || typeof options !== "object" || options === null) {
      return Reflect.apply(original, this, args);
    }
    recordCommand(Reflect.get(options, "file"), Reflect.get(options, "args"));
    const pairs: unknown = Reflect.get(options, "envPairs");
    const next = Array.isArray(pairs) ? { ...options, envPairs: patchEnvPairs(pairs) } : options;
    return Reflect.apply(original, this, [next, ...rest]);
  });
  hookSyncSpawn("spawnSync", true);
  hookSyncSpawn("execFileSync", true);
  hookSyncSpawn("execSync", false);
}

function socketPathOf(first: unknown): unknown {
  if (typeof first === "string") return Number.isNaN(Number(first)) ? first : null;
  return typeof first === "object" && first !== null && "path" in first ? first.path : null;
}

function hookListen(): void {
  replaceMethod(net.Server.prototype, "listen", (original) => function recordedListen(...args) {
    const pending = beginCreate(socketPathOf(args[0]));
    const result = runRecorded(pending, () => Reflect.apply(original, this, args));
    const missing = pending.filter((item) => !entryExists(item.path));
    voidFailed(missing, null);
    return result;
  });
}

function hookSqlite(): void {
  const sqlite = process.getBuiltinModule("node:sqlite");
  const original: unknown = Reflect.get(sqlite, "DatabaseSync");
  if (!isCallable(original)) return;
  const recorded = new Proxy(original, {
    construct(target, args: unknown[], newTarget): object {
      const made: unknown = runRecorded(beginCreate(args[0]), (): unknown => Reflect.construct(target, args, newTarget));
      if (typeof made !== "object" || made === null) throw new TypeError("DatabaseSync did not construct an object.");
      return made;
    },
  });
  Reflect.set(sqlite, "DatabaseSync", recorded);
}

export function installProcessHooks(): void {
  hookChildProcess();
  hookListen();
  hookSqlite();
}
