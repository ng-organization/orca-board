// 核对有没有漏认会读真实文档的测试（#1265）：一个测试文件读了真实文档，又没被 doc-reading-tests.ts 认出来，这个文件就红。
// 同一个文件两种用法：测试进程里由统一隔离的 setup 装上；Node 子进程里由 NODE_OPTIONS 的 --import 预加载，读到的记进汇报目录。
// 汇报目录写在 --import 的网址参数里，不另加环境变量：产品代码给子进程筛环境变量时只留 NODE_OPTIONS。
//
// 管得到：
//   - 测试进程、它起的 Node 子进程用 node:fs 读内容（读、打开、复制），包括经软链接读的。
//   - 隔着 bash 等程序再起的 Node，只要 NODE_OPTIONS 一路传下去。
// 管不到：
//   - git、bash、cat、tar 这类不是 Node 的程序自己读的文件，git 从仓库对象里取的文档内容。
//   - 中途被清掉或换掉 NODE_OPTIONS 的 Node；测试进程里另开的 worker 线程。
//   - 只看文件在不在、只列目录名；Vite 主进程替测试读的（例如 ?raw 引入）。
//   这几种读到真实文档的测试，要靠人加 // @reads-real-docs: 那一行。
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, relative, resolve, sep } from "node:path";
import { URL as NodeUrl, fileURLToPath, pathToFileURL } from "node:url";
import { isRealDocPath } from "./real-docs-paths.ts";

export const DOC_READS_DIR_NAME = "doc-reads";

const STATE_KEY = Symbol.for("orca-board.test-runner-isolation.docs-guard-state");
const VITEST_WORKER_KEY = "__vitest_worker__";
const REPORT_DIR_PARAM = "doc-reads";
const TEST_FILE_NOTE = "test-file";
const REPORT_EXTENSION = ".txt";
const NODE_OPTIONS_ENV = "NODE_OPTIONS";

type AnyFn = (...args: unknown[]) => unknown;

/** 装钩子之前的原函数：守卫自己读写都用它们，不会记到自己头上。 */
const { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } = fs;
const REPO_ROOT = realpathSync(resolve(import.meta.dirname, "..", "..", ".."));

interface DocsGuardState {
  /** 当前测试文件（或当前子进程）读过的真实文档，仓库相对路径。 */
  readonly reads: Set<string>;
  /** 子进程要把读到的记进哪些目录；子 vitest 里会有外层给的那个。 */
  readonly reportDirs: Set<string>;
  /** 给子进程建汇报目录的地方；null 表示还没轮到任何测试文件。 */
  childReportsBase: string | null;
  /** 当前测试文件的子进程汇报目录，第一次起子进程时才建。 */
  childReportDir: string | null;
}

function isDocsGuardState(value: unknown): value is DocsGuardState {
  return typeof value === "object" && value !== null && Reflect.get(value, "reads") instanceof Set;
}

// ---- 认出读的是不是真实文档 ----

function toPathString(target: unknown): string | null {
  if (typeof target === "string") return target;
  if (Buffer.isBuffer(target)) return target.toString("utf8");
  if (typeof target !== "object" || target === null) return null;
  const href: unknown = Reflect.get(target, "href");
  return typeof href === "string" && href.startsWith("file:") ? fileURLToPath(new NodeUrl(href)) : null;
}

function toRepoPath(absolutePath: string): string {
  return relative(REPO_ROOT, absolutePath).split(sep).join("/");
}

function toRealDoc(target: unknown): string | null {
  const path = toPathString(target);
  if (path?.endsWith(".md") !== true) return null;
  const direct = toRepoPath(resolve(path));
  if (isRealDocPath(direct)) return direct;
  const real = toRepoPath(realpathSync(path));
  return isRealDocPath(real) ? real : null;
}

/** 复制整个目录、又没给 filter 时，里面随便一个真实文档；仓库根只看第一层，免得走进 node_modules。 */
function anyDocInDir(target: unknown): string | null {
  const path = toPathString(target);
  if (path === null) return null;
  const dir = toRepoPath(realpathSync(path));
  if (dir !== "" && !isRealDocPath(`${dir}/any.md`)) return null;
  const names = readdirSync(join(REPO_ROOT, dir), { recursive: dir !== "", encoding: "utf8" });
  const docs = names.map((name) => toRepoPath(join(REPO_ROOT, dir, name))).filter(isRealDocPath);
  return docs.sort()[0] ?? null;
}

function record(state: DocsGuardState, find: (target: unknown) => string | null, target: unknown): void {
  try {
    const doc = find(target);
    if (doc === null || state.reads.has(doc)) return;
    state.reads.add(doc);
    for (const dir of state.reportDirs) appendFileSync(join(dir, `${String(process.pid)}${REPORT_EXTENSION}`), `${doc}\n`);
  } catch (err: unknown) {
    // 路径不存在、网址不合法、汇报目录已经收走：Node 报的错都带 code，不能变成被测代码看得见的错误，原来那次读该成就成、该错就错。
    if (err instanceof Error && "code" in err) return;
    throw err;
  }
}

// ---- 装到 node:fs 上 ----

function patchMethod(owner: object, name: string, before: (args: unknown[]) => unknown[]): void {
  const original: unknown = Reflect.get(owner, name);
  if (typeof original !== "function") throw new Error(`Expected fs.${name} to be a function.`);
  const wrapped: AnyFn = function patchedFsMethod(this: unknown, ...args: unknown[]): unknown {
    const result: unknown = Reflect.apply(original, this, before(args));
    return result;
  };
  for (const key of ["name", "length"]) {
    Object.defineProperty(wrapped, key, { configurable: true, value: Reflect.get(original, key) });
  }
  Object.defineProperty(owner, name, { configurable: true, enumerable: true, writable: true, value: wrapped });
}

function watchCopiedTree(state: DocsGuardState, args: unknown[]): unknown[] {
  const [source, target, options, ...rest] = args;
  record(state, toRealDoc, source);
  const given: object = typeof options === "object" && options !== null ? options : {};
  const filter: unknown = Reflect.get(given, "filter");
  if (typeof filter !== "function") {
    record(state, anyDocInDir, source);
    return args;
  }
  const watchedFilter: AnyFn = (...filterArgs) => {
    const verdict: unknown = Reflect.apply(filter, undefined, filterArgs);
    const settle = (keep: unknown): void => {
      if (keep !== undefined && keep !== null && keep !== false) record(state, toRealDoc, filterArgs[0]);
    };
    if (!(verdict instanceof Promise)) {
      settle(verdict);
      return verdict;
    }
    return verdict.then((keep: unknown) => {
      settle(keep);
      return keep;
    });
  };
  return [source, target, { ...given, filter: watchedFilter }, ...rest];
}

function installHooks(state: DocsGuardState): void {
  const watchFirstArg = (args: unknown[]): unknown[] => {
    record(state, toRealDoc, args[0]);
    return args;
  };
  const watchTree = (args: unknown[]): unknown[] => watchCopiedTree(state, args);
  for (const name of ["readFile", "readFileSync", "open", "openSync", "openAsBlob", "createReadStream", "copyFile", "copyFileSync"]) {
    patchMethod(fs, name, watchFirstArg);
  }
  for (const name of ["readFile", "open", "copyFile"]) patchMethod(fs.promises, name, watchFirstArg);
  patchMethod(fs, "cp", watchTree);
  patchMethod(fs, "cpSync", watchTree);
  patchMethod(fs.promises, "cp", watchTree);
  syncBuiltinESMExports();
}

function getInstalledState(): DocsGuardState {
  const existing: unknown = Reflect.get(globalThis, STATE_KEY);
  if (isDocsGuardState(existing)) return existing;
  const state: DocsGuardState = { reads: new Set(), reportDirs: new Set(), childReportsBase: null, childReportDir: null };
  Reflect.set(globalThis, STATE_KEY, state);
  installHooks(state);
  return state;
}

// ---- 测试进程这一侧 ----

function getCurrentTestFile(): string | null {
  const worker: unknown = Reflect.get(globalThis, VITEST_WORKER_KEY);
  const file: unknown = typeof worker === "object" && worker !== null ? Reflect.get(worker, "filepath") : undefined;
  return typeof file === "string" ? file : null;
}

/** 每个测试文件开始时调一次：清掉上一个文件的记录；reportsBase 是给子进程建汇报目录的地方。 */
export function installDocsGuard(reportsBase: string): void {
  const state = getInstalledState();
  state.reads.clear();
  state.childReportsBase = reportsBase;
  state.childReportDir = null;
}

/** 给子进程的环境变量接上预加载，原有的 NODE_OPTIONS 原样留在前面。 */
export function withDocsGuardPreload(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const state = getInstalledState();
  const testFile = getCurrentTestFile();
  if (state.childReportsBase === null || testFile === null) return { ...env };
  if (state.childReportDir === null) {
    mkdirSync(state.childReportsBase, { recursive: true, mode: 0o700 });
    state.childReportDir = mkdtempSync(join(state.childReportsBase, "file-"));
    writeFileSync(join(state.childReportDir, TEST_FILE_NOTE), testFile, "utf8");
  }
  const preload = pathToFileURL(import.meta.filename);
  preload.searchParams.set(REPORT_DIR_PARAM, state.childReportDir);
  const existing = env[NODE_OPTIONS_ENV]?.trim() ?? "";
  const option = `--import=${preload.href}`;
  if (existing.split(/\s+/u).includes(option)) return { ...env };
  return { ...env, [NODE_OPTIONS_ENV]: existing === "" ? option : `${existing} ${option}` };
}

/** 取走一个汇报目录里子进程记下的文档；取过的删掉，之后再出现的就是测试文件结束以后才读的。 */
function takeChildReads(dir: string): readonly string[] {
  return readdirSync(dir).filter((name) => name.endsWith(REPORT_EXTENSION)).flatMap((name) => {
    const path = join(dir, name);
    const docs = readFileSync(path, "utf8").split("\n").filter((line) => line.length > 0);
    rmSync(path, { force: true });
    return docs;
  });
}

function describeMissedReader(testFile: string, docs: readonly string[]): string {
  return [
    `${testFile} reads real docs but is not recognized as a doc-reading test: ${[...new Set(docs)].sort().join(", ")}.`,
    "A docs-only change would skip it. Add this line to the test file:",
    "// @reads-real-docs: <为什么>",
  ].join("\n");
}

async function assertCurrentFileRecognized(): Promise<void> {
  const state = getInstalledState();
  const testFile = getCurrentTestFile();
  if (testFile === null) return;
  const docs = [...state.reads, ...(state.childReportDir === null ? [] : takeChildReads(state.childReportDir))];
  if (docs.length === 0) return;
  // 真读到文档了才加载、才去认，平时不花这份时间。
  const { isRecognizedDocReader } = await import("./doc-reading-tests.ts");
  if (!isRecognizedDocReader(testFile)) throw new Error(describeMissedReader(testFile, docs));
}

export async function registerDocsGuardHooks(): Promise<void> {
  // 单独拿 node 加载 setup 时没有正在跑的测试文件，挂不了钩子。
  if (getCurrentTestFile() === null) return;
  const { afterAll } = await import("vitest");
  afterAll(assertCurrentFileRecognized);
}

/**
 * 整次运行收尾时再查一遍：测试文件结束以后，还活着的子进程才读的文档。
 * 怎么认由调用方传进来：收尾时 vitest 已经在关，这里再去加载模块不可靠；也不能在文件头引，子进程预加载时会跟着读。
 */
export function assertNoLateDocReads(reportsBase: string, isRecognized: (testFile: string) => boolean): void {
  if (!fs.existsSync(reportsBase)) return;
  const messages: string[] = [];
  for (const name of readdirSync(reportsBase).sort()) {
    const dir = join(reportsBase, name);
    const docs = takeChildReads(dir);
    if (docs.length === 0) continue;
    const testFile = readFileSync(join(dir, TEST_FILE_NOTE), "utf8");
    if (!isRecognized(testFile)) messages.push(describeMissedReader(testFile, docs));
  }
  if (messages.length > 0) throw new Error(messages.join("\n"));
}

// ---- 子进程这一侧：被 --import 预加载时，网址里带着汇报目录 ----

const inheritedReportDir = new NodeUrl(import.meta.url).searchParams.get(REPORT_DIR_PARAM);
if (inheritedReportDir !== null) getInstalledState().reportDirs.add(inheritedReportDir);
