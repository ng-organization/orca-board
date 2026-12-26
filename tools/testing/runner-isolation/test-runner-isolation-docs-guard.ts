import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, relative, resolve, sep } from "node:path";
import { URL as NodeUrl, fileURLToPath } from "node:url";
import { isRealDocPath } from "./real-docs-paths.ts";

export const DOC_READS_DIR_NAME = "doc-reads";

const STATE_KEY = Symbol.for("orca-board.test-runner-isolation.docs-guard-state");
const VITEST_WORKER_KEY = "__vitest_worker__";
// https://nodejs.org/api/cli.html#--disable-warningcode-or-type
const REPORT_DIR_OPTION = "--disable-warning=orca-doc-reads:";
const REPORT_DIRS_IN_OPTIONS = /--disable-warning=orca-doc-reads:([^\s"]+)/gu;
const TEST_FILE_NOTE = "test-file";
const REPORT_EXTENSION = ".txt";
const NODE_OPTIONS_ENV = "NODE_OPTIONS";

type AnyFn = (...args: unknown[]) => unknown;

const { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } = fs;
const REPO_ROOT = realpathSync(resolve(import.meta.dirname, "..", "..", ".."));

interface DocsGuardState {
  readonly reads: Set<string>;
  readonly reportDirs: Set<string>;
  childReportsBase: string | null;
  childReportDir: string | null;
}

function isDocsGuardState(value: unknown): value is DocsGuardState {
  return typeof value === "object" && value !== null && Reflect.get(value, "reads") instanceof Set;
}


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

function anyDocInDir(target: unknown): string | null {
  const path = toPathString(target);
  if (path === null) return null;
  const dir = toRepoPath(realpathSync(path));
  if (dir !== "" && !isRealDocPath(`${dir}/any.md`)) return null;
  const names = readdirSync(join(REPO_ROOT, dir), { recursive: dir !== "", encoding: "utf8" });
  const docs = names.map((name) => toRepoPath(join(REPO_ROOT, dir, name))).filter(isRealDocPath);
  return docs.sort()[0] ?? null;
}

type ReportResult = { readonly ok: true } | { readonly ok: false; readonly runIsOver: boolean; readonly reason: string };

function reportTo(dir: string, doc: string): ReportResult {
  try {
    appendFileSync(join(dir, `${String(process.pid)}${REPORT_EXTENSION}`), `${doc}\n`);
    return { ok: true };
  } catch (err: unknown) {
    const runIsOver = err instanceof Error && "code" in err && err.code === "ENOENT";
    return { ok: false, runIsOver, reason: String(err) };
  }
}

function record(state: DocsGuardState, find: (target: unknown) => string | null, target: unknown): void {
  let doc: string | null;
  try {
    doc = find(target);
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err) return;
    throw err;
  }
  if (doc === null || state.reads.has(doc)) return;
  state.reads.add(doc);
  for (const dir of state.reportDirs) {
    const report = reportTo(dir, doc);
    if (!report.ok && !report.runIsOver) process.stderr.write(`Docs guard could not report that ${doc} was read: ${report.reason}\n`);
  }
}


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
  const watchedFilter = function watchedFilter(this: unknown, ...filterArgs: unknown[]): unknown {
    const verdict: unknown = Reflect.apply(filter, this, filterArgs);
    const settle = (keep: unknown): void => {
      const copied = Boolean(keep);
      if (copied) record(state, toRealDoc, filterArgs[0]);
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


function getCurrentTestFile(): string | null {
  const worker: unknown = Reflect.get(globalThis, VITEST_WORKER_KEY);
  const file: unknown = typeof worker === "object" && worker !== null ? Reflect.get(worker, "filepath") : undefined;
  return typeof file === "string" ? file : null;
}

export function installDocsGuard(reportsBase: string): void {
  const state = getInstalledState();
  state.reads.clear();
  state.childReportsBase = reportsBase;
  state.childReportDir = null;
}

// https://nodejs.org/api/cli.html#--importmodule
// https://nodejs.org/api/cli.html#node_optionsoptions
function preloadOption(): string {
  const option = `--require=${import.meta.filename}`;
  return /[\s"\\]/u.test(option) ? `"${option.replaceAll(/["\\]/gu, "\\$&")}"` : option;
}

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
  const existing = env[NODE_OPTIONS_ENV]?.trim() ?? "";
  const added = [preloadOption(), `${REPORT_DIR_OPTION}${encodeURIComponent(state.childReportDir)}`]
    .filter((option) => !existing.includes(option));
  return { ...env, [NODE_OPTIONS_ENV]: [existing, ...added].filter((part) => part !== "").join(" ") };
}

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
  const { isRecognizedDocReader } = await import("./doc-reading-tests.ts");
  if (!isRecognizedDocReader(testFile)) throw new Error(describeMissedReader(testFile, docs));
}

export async function registerDocsGuardHooks(): Promise<void> {
  if (getCurrentTestFile() === null) return;
  const { afterAll } = await import("vitest");
  afterAll(assertCurrentFileRecognized);
}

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


for (const [, encoded = ""] of (process.env[NODE_OPTIONS_ENV] ?? "").matchAll(REPORT_DIRS_IN_OPTIONS)) {
  getInstalledState().reportDirs.add(decodeURIComponent(encoded));
}
