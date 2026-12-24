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

function readFiles(lines: readonly string[]): LoggedFile[] {
  const files: LoggedFile[] = [];
  let current: LoggedFile | null = null;
  let suites: { indent: number; name: string }[] = [];
  for (const line of lines) {
    const header = FILE_LINE.exec(line);
    if (header !== null) {
      const [, project = "", file = "", ms] = header;
      current = { project, file, ms: ms === undefined ? null : Number(ms), tests: [] };
      suites = [];
      files.push(current);
    } else if (!line.startsWith(" ") || line.trim() === "") {
      current = null;
    } else if (current !== null) {
      const child = CHILD_LINE.exec(line);
      if (child !== null) readChild(child, suites, current);
    }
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
