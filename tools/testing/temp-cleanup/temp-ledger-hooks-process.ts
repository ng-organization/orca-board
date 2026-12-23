import childProcess from "node:child_process";
import net from "node:net";
import { basename, join } from "node:path";
import { isCallable, replaceMethod, runRecorded } from "./temp-ledger-hooks-fs.ts";
import { TEMP_LEDGER_ENV, beginCreate, encodeRuns, entryExists, recorderState, voidFailed } from "./temp-ledger-recorder.ts";

// 挂在起子进程、绑 Unix socket、开 SQLite 文件这几处。
// 子进程：环境里补上预加载和账本位置，Node 子进程、孙进程照样记账；非 Node 的命令按参数里写着的完整路径记。
const NODE_OPTIONS_ENV = "NODE_OPTIONS";
/** 不写 new URL("…", import.meta.url)：界面测试的 happy-dom 环境里 vite 会把它改写成 http 地址。 */
const PRELOAD_PATH = join(import.meta.dirname, "temp-ledger.ts");
const ABSOLUTE_PATH_IN_TEXT = /(?<![\w.~$}/-])\/[^\s'"`;&|<>()]+/gu;
const QUOTED_ABSOLUTE_PATH = /'(\/[^']+)'|"(\/[^"]+)"/gu;
const OPTION_WITH_PATH = /^--?[\w-]+=(\/.+)$/u;
/** 带通配、变量、转义的不是写全了的路径，证明不了最后叫什么。 */
const NOT_LITERAL = /[*?[\]{}$`\\]/u;

function preloadOption(): string {
  const option = `--require=${PRELOAD_PATH}`;
  return /[\s"\\]/u.test(option) ? `"${option.replaceAll(/["\\]/gu, "\\$&")}"` : option;
}

/** 子进程环境里要改的变量；NODE_OPTIONS 只追加，已经有预加载的不重复加。 */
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

/** 命令参数里写着的绝对路径：整个参数就是路径的、--选项=路径、shell 命令文本里的（带不带引号都认）。 */
export function literalPathsIn(argument: string): string[] {
  const found = [...argument.matchAll(ABSOLUTE_PATH_IN_TEXT)].map((match) => match[0]);
  for (const match of argument.matchAll(QUOTED_ABSOLUTE_PATH)) found.push(match[1] ?? match[2] ?? "");
  if (argument.startsWith("/")) found.push(argument);
  const optionValue = OPTION_WITH_PATH.exec(argument)?.[1];
  if (optionValue !== undefined) found.push(optionValue);
  return [...new Set(found)].filter((path) => path !== "" && !NOT_LITERAL.test(path));
}

/** Node 子进程自己会记账，不看它的参数。 */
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
  // spawn、exec、execFile、fork 的异步写法最后都走这里，参数和环境已经定型。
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
    // 绑不上时 listen 不抛错、改发 error 事件；绑定本身是同步的，这时没有就是没建成。
    const missing = pending.filter((item) => !entryExists(item.path));
    voidFailed(missing, null);
    return result;
  });
}

function hookSqlite(): void {
  // node:sqlite 的具名导出在第一次 import 时定死、事后同步不了，所以这里不用 import，趁别人还没引先换掉。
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
