import fs from "node:fs";
import { join, resolve, sep } from "node:path";
// URL 要从这里引：happy-dom 会换掉全局的 URL，用全局的认不出 Node 的 file: URL。
import { URL, fileURLToPath } from "node:url";
import { threadId } from "node:worker_threads";

// 账本：一次运行一本，放在运行目录里，一行一条。
//   add <编号> <路径>   要在共用目录直接一层建这个条目（先记账、后动手，动手后马上被杀也不丢）
//   void <编号>         上面那次没建成，作废
//   end                 收尾时由主进程写，顺带证明账到最后都写得进
// 本文件会被预加载进每个 Node 子进程，只许用 Node 自带的模块。
// 加载时先留一份原函数：记账自己的读写不经过挂钩，也不受别的预加载影响。
const { closeSync, constants, lstatSync, openSync, readFileSync, statSync, writeFileSync, writeSync } = fs;
const LEDGER_FILE_NAME = "temp-ledger.log";
const LEDGER_FILE_MODE = 0o600;
const APPEND_FLAGS = constants.O_WRONLY | constants.O_APPEND;
/** 进程号会被系统重用，加上启动时刻才不会撞编号。 */
const WRITER_ID = `${String(process.pid)}.${String(threadId)}.${String(process.hrtime.bigint())}`;

let nextSequence = 0;

class TempLedgerError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "TempLedgerError";
  }
}

export function ledgerFileOf(runRoot: string): string {
  return join(runRoot, LEDGER_FILE_NAME);
}

export function createLedgerFile(runRoot: string): void {
  writeFileSync(ledgerFileOf(runRoot), "", { flag: "wx", mode: LEDGER_FILE_MODE });
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 一条记录一次 write：O_APPEND 下几个进程同时追加也不会互相插断。 */
function appendLine(runRoot: string, line: string): void {
  const file = ledgerFileOf(runRoot);
  const bytes = Buffer.from(`${line}\n`, "utf8");
  try {
    const fd = openSync(file, APPEND_FLAGS);
    try {
      const written = writeSync(fd, bytes);
      if (written !== bytes.length) {
        throw new Error(`only ${String(written)} of ${String(bytes.length)} bytes were written`);
      }
    } finally {
      closeSync(fd);
    }
  } catch (err: unknown) {
    // 运行目录整个没了，说明那次运行已经收尾，没有账可记；目录还在而账写不进才是坏了。
    if (lstatSync(runRoot, { throwIfNoEntry: false }) === undefined) return;
    throw new TempLedgerError(`Test temp ledger is not writable (${file}): ${describe(err)}`, err);
  }
}

function appendAdd(runRoot: string, path: string): string {
  nextSequence += 1;
  const id = `${WRITER_ID}.${String(nextSequence)}`;
  appendLine(runRoot, `add ${id} ${encodeURIComponent(path.toWellFormed())}`);
  return id;
}

function appendVoid(runRoot: string, id: string): void {
  appendLine(runRoot, `void ${id}`);
}

function applyLine(line: string, added: Map<string, string>): boolean {
  const [kind, id, path, ...rest] = line.split(" ");
  if (rest.length > 0 || id === undefined) return false;
  if (kind === "add" && path !== undefined && path.length > 0) {
    added.set(id, decodeURIComponent(path));
    return true;
  }
  return kind === "void" && path === undefined && added.delete(id);
}

/** 每条都带着换行一次写完；账尾没有换行就是最后一条没写全，再往后追加会粘成另一条。 */
function assertLastLineComplete(file: string): void {
  const raw = readFileSync(file, "utf8");
  if (raw !== "" && !raw.endsWith("\n")) {
    throw new TempLedgerError(`Test temp ledger is corrupt (${file}): its last line is cut off: ${raw.slice(raw.lastIndexOf("\n") + 1)}`);
  }
}

/** 收尾读账。账没了、写不进、有认不出的行，一律报错，不当成「没有漏」。 */
export function closeAndReadLedger(runRoot: string): ReadonlySet<string> {
  const file = ledgerFileOf(runRoot);
  let raw: string;
  try {
    assertLastLineComplete(file);
    appendLine(runRoot, "end");
    raw = readFileSync(file, "utf8");
  } catch (err: unknown) {
    if (err instanceof TempLedgerError) throw err;
    throw new TempLedgerError(`Test temp ledger is not readable (${file}): ${describe(err)}`, err);
  }
  const added = new Map<string, string>();
  for (const [index, line] of raw.split("\n").entries()) {
    if (line === "" || line === "end") continue;
    if (!applyLine(line, added)) {
      throw new TempLedgerError(`Test temp ledger is corrupt (${file}, line ${String(index + 1)}): ${line}`);
    }
  }
  return new Set(added.values());
}

// ---- 判断要不要记 ----

// 记账的判断部分：一个路径会不会在共用目录直接一层冒出 orca-*、冒出之前在不在。
// 一个进程可能同时属于套着的几次运行（测试里再起一套 vitest），每次运行各记各的账、各认各的共用目录。
export const TEMP_LEDGER_ENV = "ORCA_TEST_TEMP_LEDGER";

const ENTRY_PREFIX = "orca-";
const NOT_REACHABLE_CODES = new Set(["EACCES", "EPERM", "ELOOP", "ENAMETOOLONG"]);

export interface TempLedgerRun {
  readonly runRoot: string;
  /** 共用目录（系统临时目录、短目录基址），已解开符号链接。 */
  readonly baseDirs: readonly string[];
}

interface SharedDir {
  readonly dir: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

interface ActiveRun extends TempLedgerRun {
  readonly shared: readonly SharedDir[];
}

interface RecorderState {
  runs: readonly ActiveRun[];
  hooked: boolean;
}

export interface PendingEntry {
  readonly runRoot: string;
  readonly id: string;
  readonly path: string;
  readonly existed: boolean;
}

declare global {
  var orcaTempLedgerState: RecorderState | undefined;
}

/** 预加载和 vitest 各会加载一份本模块，状态放全局，两份认同一个。 */
export function recorderState(): RecorderState {
  return (globalThis.orcaTempLedgerState ??= { runs: [], hooked: false });
}

function errnoCodeOf(err: unknown): string | null {
  return err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : null;
}

/** 走不到的路径当作没有：真要在那里建东西，那次调用自己会报错。 */
function orAbsent<T>(probe: () => T | undefined): T | undefined {
  try {
    return probe();
  } catch (err: unknown) {
    if (NOT_REACHABLE_CODES.has(errnoCodeOf(err) ?? "")) return undefined;
    throw err;
  }
}

export function entryExists(path: string): boolean {
  return orAbsent(() => lstatSync(path, { throwIfNoEntry: false })) !== undefined;
}

export function addRun(run: TempLedgerRun): void {
  const state = recorderState();
  if (state.runs.some((item) => item.runRoot === run.runRoot)) return;
  const shared: SharedDir[] = [];
  for (const dir of new Set(run.baseDirs)) {
    const info = orAbsent(() => statSync(dir, { bigint: true, throwIfNoEntry: false }));
    if (info !== undefined) shared.push({ dir, dev: info.dev, ino: info.ino });
  }
  state.runs = [...state.runs, { runRoot: run.runRoot, baseDirs: run.baseDirs, shared }];
}

export function removeRun(runRoot: string): void {
  const state = recorderState();
  state.runs = state.runs.filter((item) => item.runRoot !== runRoot);
}

export function encodeRuns(runs: readonly TempLedgerRun[]): string {
  return runs.map((run) => [run.runRoot, ...run.baseDirs].map((dir) => encodeURIComponent(dir)).join(",")).join(";");
}

export function decodeRuns(raw: string): TempLedgerRun[] {
  return raw.split(";").map((part) => {
    const [runRoot, ...baseDirs] = part.split(",").map((dir) => decodeURIComponent(dir));
    if (runRoot === undefined || runRoot === "" || baseDirs.length === 0) {
      throw new Error(`Invalid ${TEMP_LEDGER_ENV}: ${raw}`);
    }
    return { runRoot, baseDirs };
  });
}

/** Node 的路径参数可以是字符串、Buffer、file: URL；别的（文件描述符等）不是路径。 */
function toPathText(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8");
  return value instanceof URL && value.protocol === "file:" ? fileURLToPath(value) : null;
}

function sharedDirAt(parent: string, shared: readonly SharedDir[]): SharedDir | undefined {
  const named = shared.find((item) => item.dir === parent);
  if (named !== undefined) return named;
  const info = orAbsent(() => statSync(parent, { bigint: true, throwIfNoEntry: false }));
  return info === undefined ? undefined : shared.find((item) => item.ino === info.ino && item.dev === info.dev);
}

interface SharedEntry {
  readonly path: string;
  /** 这个条目就是路径本身；false 表示只是路上经过的上层目录，可能是别人的。 */
  readonly isTarget: boolean;
}

/** 路径上、共用目录直接一层的 orca-*；路上的符号链接（macOS 的 /tmp 等）按同一个目录认。 */
function sharedEntriesOn(path: string, shared: readonly SharedDir[]): SharedEntry[] {
  const parts = resolve(path).split(sep);
  const found: SharedEntry[] = [];
  for (const [index, name] of parts.entries()) {
    if (!name.startsWith(ENTRY_PREFIX)) continue;
    const parent = parts.slice(0, index).join(sep);
    const base = sharedDirAt(parent === "" ? sep : parent, shared);
    if (base !== undefined) found.push({ path: join(base.dir, name), isTarget: index === parts.length - 1 });
  }
  return found;
}

/**
 * 动手之前记账：只记现在还没有的。replaces 表示会顶掉原有的（改名）：目标本身原来有也算这次建的，
 * 经过的上层目录不会被顶掉，仍是原来没有才记。
 */
export function beginCreate(value: unknown, replaces = false): PendingEntry[] {
  const { runs } = recorderState();
  const path = runs.length === 0 ? null : toPathText(value);
  if (path === null || path.includes("\0")) return [];
  const pending: PendingEntry[] = [];
  for (const run of runs) {
    for (const entry of sharedEntriesOn(path, run.shared)) {
      const existed = entryExists(entry.path);
      if (!existed || (replaces && entry.isTarget)) {
        pending.push({ runRoot: run.runRoot, id: appendAdd(run.runRoot, entry.path), path: entry.path, existed });
      }
    }
  }
  return pending;
}

/** 没建成的作废；失败了但东西已经冒出来的（如递归复制到一半）仍算自己的。 */
export function voidFailed(pending: readonly PendingEntry[], err: unknown): void {
  const takenByOthers = errnoCodeOf(err) === "EEXIST";
  for (const item of pending) {
    if (takenByOthers || item.existed || !entryExists(item.path)) appendVoid(item.runRoot, item.id);
  }
}

/** 事后才知道名字的（mkdtemp）：建成后立刻记。它只建最后一层，经过的上层目录一定原来就有，不记。 */
export function recordCreated(value: unknown): void {
  const path = toPathText(value);
  if (path === null) return;
  for (const run of recorderState().runs) {
    for (const entry of sharedEntriesOn(path, run.shared)) {
      if (entry.isTarget) appendAdd(run.runRoot, entry.path);
    }
  }
}
