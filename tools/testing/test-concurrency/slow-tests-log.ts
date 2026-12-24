// 从 GitHub 任务日志原文里认出 vitest 默认打印器的文件行和单条用时（#1679）。认不出就抛错，不给半份。
import { stripVTControlCharacters } from "node:util";

interface LoggedTest {
  /** "组名 > … > 名字" */
  readonly test: string;
  readonly ms: number;
}

export interface LoggedFile {
  readonly project: string;
  readonly file: string;
  /** 整个跳过的文件没有用时。 */
  readonly ms: number | null;
  readonly tests: LoggedTest[];
}

const STAMP = /^\d{4}-\d\d-\d\dT[\d:.]+Z ?/u;
const RUN_LINE = /^ RUN {2}v/u;
// decide-test-scope.ts 打的那行，冒号是全角的。
const DOCS_SCOPE_LINE = /^scope=(docs|full)：/u;
const CONSOLE_LINE = /^std(?:out|err) \| /u;
const SUMMARY_LINE = /^ Test Files {2}.*\((\d+)\)$/u;
const FILE_LINE = /^ [✓❯×↓] {2}(\S+) {2}(\S+) \([^)]*\)(?: (\d+)ms)?(?: \d+ MB heap used)?$/u;
const CHILD_LINE = /^( {3,})([✓❯×↓]) (.+)$/u;
const TEST_TAIL = /^(.+?) (\d+)ms(?: \((?:retry|repeat) x\d+\))*(?: \d+ MB heap used)?$/u;
const SUITE_TAIL = /^(.+) \(\d+(?: [^)]*)?\)$/u;

function cleanLines(log: string): string[] {
  return log
    .replace(/^\uFEFF/u, "")
    .split("\n")
    .map((line) => stripVTControlCharacters(line.replace(STAMP, "")).replace(/\r$/u, ""));
}

export function hasVitestRun(log: string): boolean {
  return cleanLines(log).some((line) => RUN_LINE.test(line));
}

/** ci.yml 装依赖之前判出来的范围是不是纯文档。开跑以后的同样字样是测试打的，不算。 */
export function isDocsOnlyRun(log: string): boolean {
  for (const line of cleanLines(log)) {
    if (RUN_LINE.test(line)) break;
    const scope = DOCS_SCOPE_LINE.exec(line);
    if (scope !== null) return scope[1] === "docs";
  }
  return false;
}

/** 文件行下面的一行：是组就记进层级，是测试就记下用时，别的是混进来的输出。 */
function readChild(match: RegExpExecArray, suites: { indent: number; name: string }[], file: LoggedFile): void {
  const [, spaces = "", mark = "", rest = ""] = match;
  const indent = spaces.length;
  const timed = TEST_TAIL.exec(rest);
  const suite = timed === null ? SUITE_TAIL.exec(rest) : null;
  if (timed === null && suite === null) return;
  while ((suites.at(-1)?.indent ?? 0) >= indent) suites.pop();
  if (suite !== null) {
    suites.push({ indent, name: suite[1] ?? "" });
  } else if (mark === "✓" || mark === "×") {
    const test = [...suites.map((entry) => entry.name), timed?.[1] ?? ""].join(" > ");
    file.tests.push({ test, ms: Number(timed?.[2]) });
  }
}

/** 读到哪了。一段 = 两个空行之间的行。 */
interface Cursor {
  /** 现在归属的文件；空行和控制台块开头让它结束。 */
  current: LoggedFile | null;
  suites: { indent: number; name: string }[];
  /** 在 stdout | / stderr | 块里：像测试的行是控制台打的字。 */
  console: boolean;
  /** 本段里已经出现过归不到文件的别的行。 */
  mixed: boolean;
  /** 本段开头就像测试的行：后面紧接着文件行才说明它是哪个文件掉下来的。 */
  orphan: string | null;
}

function orphanError(line: string): Error {
  return new Error(`认不出日志：有测试用时行归不到任何文件：${line.trim()}`);
}

/** 没归属的缩进行。 */
function readLoose(line: string, cursor: Cursor): void {
  const child = CHILD_LINE.exec(line);
  const timed = child !== null && (child[2] === "✓" || child[2] === "×") && TEST_TAIL.test(child[3] ?? "");
  if (!timed) cursor.mixed = true;
  else if (cursor.mixed) throw orphanError(line);
  else cursor.orphan ??= line;
}

/** 文件行下面到下一个文件行之间的一行。混进来的没缩进的输出略过，不结束这个文件。 */
function readLine(line: string, cursor: Cursor): void {
  if (line.trim() === "") {
    Object.assign(cursor, { current: null, console: false, mixed: false, orphan: null });
  } else if (CONSOLE_LINE.test(line)) {
    Object.assign(cursor, { current: null, console: true });
  } else if (cursor.console) {
    return;
  } else if (cursor.current === null) {
    if (line.startsWith(" ")) readLoose(line, cursor);
    else cursor.mixed = true;
  } else {
    const child = CHILD_LINE.exec(line);
    if (child !== null) readChild(child, cursor.suites, cursor.current);
  }
}

function readFiles(lines: readonly string[]): LoggedFile[] {
  const files: LoggedFile[] = [];
  const cursor: Cursor = { current: null, suites: [], console: false, mixed: false, orphan: null };
  for (const line of lines) {
    const header = FILE_LINE.exec(line);
    if (header === null) {
      readLine(line, cursor);
      continue;
    }
    if (cursor.orphan !== null) throw orphanError(cursor.orphan);
    const [, project = "", file = "", ms] = header;
    const current = { project, file, ms: ms === undefined ? null : Number(ms), tests: [] };
    files.push(current);
    Object.assign(cursor, { current, suites: [], console: false, mixed: false });
  }
  return files;
}

export function parseVitestLog(log: string): LoggedFile[] {
  const lines = cleanLines(log);
  const start = lines.findIndex((line) => RUN_LINE.test(line));
  if (start === -1) throw new Error("认不出日志：没有 vitest 开跑那行（RUN v…）");
  const end = lines.findLastIndex((line) => SUMMARY_LINE.test(line));
  if (end < start) throw new Error("认不出日志：开跑以后没有汇总行（Test Files …），可能断在半路");
  const files = readFiles(lines.slice(start + 1, end));
  const total = Number(SUMMARY_LINE.exec(lines[end] ?? "")?.[1]);
  if (files.length !== total) {
    throw new Error(`认不出日志：认出 ${String(files.length)} 个文件行，汇总说有 ${String(total)} 个`);
  }
  return files;
}
