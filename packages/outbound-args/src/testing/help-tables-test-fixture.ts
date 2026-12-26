// help-tables 测试共用：解析 gh --help 选项表，以及按传入环境收集 git 子命令 -h 帮助并按脚本头剔除启动 wish 的图形脚本（使用 node:child_process、node:fs、node:path）。
import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, open, stat } from "node:fs/promises";
import { delimiter, join } from "node:path";

const GH_FLAG_REF_METAVAR_RE = /^--[a-z0-9][a-z0-9-]*$/u;
const SCRIPT_HEAD_BYTES = 8192;
const HELP_CONCURRENCY = 16;
const GIT_PROCESS_TIMEOUT_MS = 10_000;
const WISH_BIN_NAME_RE = /^wish(?:\d+(?:\.\d+)*)?$/iu;
const HELP_ALL_ALIASES_HEADER_RE = /^(?:command aliases\b|命令别名)/iu;
const HELP_ALL_ENTRY_RE = /^ {1,8}([^\s]+)(?:\s|$)/u;
const SHELL_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/u;

const SHELL_SEP_CHARS = new Set(["\n", ";", "|", "&", "(", ")", "{", "}"]);
const LEADING_SHELL_KEYWORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "do",
  "while",
  "until",
  "!",
  "time",
]);
const ENV_VALUE_FLAGS = new Set(["-u", "-C", "-P", "--unset", "--chdir"]);

type GitSubcommandSkipReason = "wish" | "missing" | "unreadable" | "external";

interface CollectGitSubcommandHelpsOptions {
  readonly gitBin: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

interface GitSubcommandHelpEntry {
  readonly cmd: string;
  readonly helpText: string;
}

interface SkippedGitSubcommand {
  readonly cmd: string;
  readonly reason: GitSubcommandSkipReason;
}

interface CollectedGitSubcommandHelps {
  readonly listed: readonly string[];
  readonly ran: readonly GitSubcommandHelpEntry[];
  readonly skipped: readonly SkippedGitSubcommand[];
}

interface ShellScanCursor {
  readonly src: string;
  pos: number;
}

interface GitExecResult {
  readonly exitError: Error | null;
  readonly abnormalError: Error | null;
  readonly timedOut: boolean;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

export function parseRealGhFlags(helpText: string): { readonly valLong: readonly string[]; readonly boolLong: readonly string[] } {
  const entries: Array<{ readonly flag: string; readonly rest: string }> = [];
  let inFlags = false;
  for (const line of helpText.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "FLAGS" || trimmed === "INHERITED FLAGS") { inFlags = true; continue; }
    if (inFlags && line.length > 0 && !line.startsWith(" ")) { inFlags = false; continue; }
    if (!inFlags || !trimmed.startsWith("-")) continue;
    const spec = trimmed.split(/\s{2,}/u)[0] ?? "";
    const m = /^(?:-[A-Za-z0-9],\s*)?(--[a-z0-9][a-z0-9-]*)(.*)$/u.exec(spec.trim());
    if (m?.[1] !== undefined) entries.push({ flag: m[1], rest: (m[2] ?? "").trim() });
  }
  const hasExplicitBool = entries.some((e) => e.rest.startsWith("[=true|false]"));
  const valLong: string[] = [];
  const boolLong: string[] = [];
  for (const { flag, rest } of entries) {
    const isBool = rest.length === 0 || rest.startsWith("[=true|false]") || (!hasExplicitBool && GH_FLAG_REF_METAVAR_RE.test(rest));
    (isBool ? boolLong : valLong).push(flag);
  }
  return { valLong, boolLong };
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

function buildIsolatedGitChildEnv(
  inputEnv: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { PATH: "" };
  for (const [key, value] of Object.entries(inputEnv)) {
    if (value !== undefined) {
      childEnv[key] = value;
    }
  }
  childEnv["FILTER_BRANCH_SQUELCH_WARNING"] = "1";
  return childEnv;
}

function invokeGitProcess(
  gitBin: string,
  args: readonly string[],
  childEnv: NodeJS.ProcessEnv,
): Promise<GitExecResult> {
  return new Promise((resolvePromise) => {
    const child = execFile(
      gitBin,
      args,
      {
        encoding: "utf8",
        timeout: GIT_PROCESS_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        env: childEnv,
      },
      (err, stdout, stderr) => {
        const timedOut = err?.killed === true || child.killed;
        const signal = err?.signal ?? child.signalCode ?? null;
        const hasNormalExitCode =
          !timedOut &&
          signal === null &&
          (err === null || typeof err.code === "number");
        const abnormalError = hasNormalExitCode
          ? null
          : (err ?? new Error(`git ${args.join(" ")} terminated abnormally`));
        resolvePromise({
          exitError: err,
          abnormalError,
          timedOut,
          signal,
          stdout,
          stderr,
        });
      },
    );
    child.stdin?.end();
  });
}

async function runRequiredGitStdout(
  gitBin: string,
  args: readonly string[],
  childEnv: NodeJS.ProcessEnv,
): Promise<string> {
  const out = await invokeGitProcess(gitBin, args, childEnv);
  const failure = out.exitError ?? out.abnormalError;
  if (failure !== null) {
    throw new Error(`git ${args.join(" ")} failed: ${failure.message}`, {
      cause: failure,
    });
  }
  return out.stdout;
}

async function resolveGitExecDir(
  gitBin: string,
  childEnv: NodeJS.ProcessEnv,
): Promise<string> {
  const stdout = await runRequiredGitStdout(gitBin, ["--exec-path"], childEnv);
  const execDir = stdout.trim();
  if (execDir.length === 0) {
    throw new Error("git --exec-path returned empty output");
  }
  return execDir;
}

function parseLineListCommands(stdout: string): readonly string[] {
  const cmds: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const cmd = rawLine.trim();
    if (cmd.length > 0 && !/\s/u.test(cmd)) {
      cmds.push(cmd);
    }
  }
  return cmds;
}

function parseHelpAllSubcommands(stdout: string): readonly string[] {
  const cmds: string[] = [];
  let inAliases = false;
  for (const rawLine of stdout.split(/\r?\n/u)) {
    if (rawLine.length === 0) continue;
    if (!rawLine.startsWith(" ") && !rawLine.startsWith("\t")) {
      inAliases = HELP_ALL_ALIASES_HEADER_RE.test(rawLine.trim());
      continue;
    }
    if (inAliases) continue;
    const match = HELP_ALL_ENTRY_RE.exec(rawLine);
    if (match?.[1] !== undefined) {
      cmds.push(match[1]);
    }
  }
  return cmds;
}

function executableBasename(target: string): string {
  const slashIdx = target.lastIndexOf("/");
  return slashIdx >= 0 ? target.slice(slashIdx + 1) : target;
}

function isWishBinaryTarget(target: string): boolean {
  return WISH_BIN_NAME_RE.test(executableBasename(target));
}

function unwrapEnvCommandTarget(tokens: readonly string[], startIdx: number): string | undefined {
  let i = startIdx;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok === undefined) return undefined;
    if (tok === "--") return tokens[i + 1];
    if (ENV_VALUE_FLAGS.has(tok)) {
      i += 2;
      continue;
    }
    if (tok.startsWith("-") || SHELL_ASSIGNMENT_RE.test(tok)) {
      i += 1;
      continue;
    }
    return tok;
  }
  return undefined;
}

function targetOrEnvLaunchesWish(
  tokens: readonly string[],
  targetIdx: number,
): boolean {
  const target = tokens[targetIdx];
  if (target === undefined) return false;
  if (isWishBinaryTarget(target)) return true;
  if (executableBasename(target) === "env") {
    const inner = unwrapEnvCommandTarget(tokens, targetIdx + 1);
    return inner !== undefined && isWishBinaryTarget(inner);
  }
  return false;
}

function shebangLaunchesWish(firstLine: string): boolean {
  if (!firstLine.startsWith("#!")) return false;
  const tokens = firstLine.slice(2).trim().split(/\s+/u).filter((t) => t.length > 0);
  return targetOrEnvLaunchesWish(tokens, 0);
}

function skipBlanksAndContinuations(cursor: ShellScanCursor): void {
  while (cursor.pos < cursor.src.length) {
    const ch = cursor.src[cursor.pos];
    if (ch === " " || ch === "\t") {
      cursor.pos += 1;
      continue;
    }
    if (ch === "\\" && cursor.src[cursor.pos + 1] === "\n") {
      cursor.pos += 2;
      continue;
    }
    break;
  }
}

function skipToLineEnd(cursor: ShellScanCursor): void {
  while (cursor.pos < cursor.src.length && cursor.src[cursor.pos] !== "\n") {
    cursor.pos += 1;
  }
}

function consumeSingleQuoted(cursor: ShellScanCursor): string {
  cursor.pos += 1;
  const start = cursor.pos;
  while (cursor.pos < cursor.src.length && cursor.src[cursor.pos] !== "'") {
    cursor.pos += 1;
  }
  const chunk = cursor.src.slice(start, cursor.pos);
  if (cursor.pos < cursor.src.length) cursor.pos += 1;
  return chunk;
}

function consumeDoubleQuotedEscape(cursor: ShellScanCursor): string {
  const next = cursor.src[cursor.pos + 1];
  if (next === "\n") {
    cursor.pos += 2;
    return "";
  }
  if (next === '"' || next === "\\" || next === "$" || next === "`") {
    cursor.pos += 2;
    return next;
  }
  cursor.pos += 1;
  return "\\";
}

function consumeDoubleQuoted(cursor: ShellScanCursor): string {
  cursor.pos += 1;
  let out = "";
  while (cursor.pos < cursor.src.length) {
    const ch = cursor.src[cursor.pos];
    if (ch === undefined || ch === '"') {
      cursor.pos += 1;
      break;
    }
    if (ch === "\\") {
      out += consumeDoubleQuotedEscape(cursor);
    } else {
      out += ch;
      cursor.pos += 1;
    }
  }
  return out;
}

function consumeUnquotedBackslash(cursor: ShellScanCursor): string {
  const next = cursor.src[cursor.pos + 1];
  if (next === "\n") {
    cursor.pos += 2;
    return "";
  }
  if (next !== undefined) {
    cursor.pos += 2;
    return next;
  }
  cursor.pos += 1;
  return "";
}

function consumeShellWord(cursor: ShellScanCursor): string {
  let word = "";
  while (cursor.pos < cursor.src.length) {
    const ch = cursor.src[cursor.pos];
    if (ch === undefined || ch === " " || ch === "\t" || SHELL_SEP_CHARS.has(ch)) {
      break;
    }
    if (ch === "'") {
      word += consumeSingleQuoted(cursor);
    } else if (ch === '"') {
      word += consumeDoubleQuoted(cursor);
    } else if (ch === "\\") {
      word += consumeUnquotedBackslash(cursor);
    } else {
      word += ch;
      cursor.pos += 1;
    }
  }
  return word;
}

function splitShellCommands(scriptHead: string): readonly (readonly string[])[] {
  const cursor: ShellScanCursor = { src: scriptHead, pos: 0 };
  const commands: string[][] = [];
  let current: string[] = [];
  while (cursor.pos < cursor.src.length) {
    skipBlanksAndContinuations(cursor);
    const ch = cursor.src[cursor.pos];
    if (ch === undefined) break;
    if (ch === "#") {
      skipToLineEnd(cursor);
    } else if (SHELL_SEP_CHARS.has(ch)) {
      if (current.length > 0) {
        commands.push(current);
        current = [];
      }
      cursor.pos += 1;
    } else {
      current.push(consumeShellWord(cursor));
    }
  }
  if (current.length > 0) commands.push(current);
  return commands;
}

function findExecTargetIndex(words: readonly string[], startIdx: number): number {
  let i = startIdx;
  while (i < words.length) {
    const word = words[i];
    if (word === undefined) return -1;
    if (word === "--") return i + 1;
    if (word === "-a") {
      i += 2;
      continue;
    }
    if (word === "-c" || word === "-l") {
      i += 1;
      continue;
    }
    return i;
  }
  return -1;
}

function shellCommandExecsWish(words: readonly string[]): boolean {
  let idx = 0;
  while (idx < words.length) {
    const word = words[idx];
    if (word !== undefined && (LEADING_SHELL_KEYWORDS.has(word) || SHELL_ASSIGNMENT_RE.test(word))) {
      idx += 1;
      continue;
    }
    break;
  }
  if (words[idx] !== "exec") return false;
  const targetIdx = findExecTargetIndex(words, idx + 1);
  return targetIdx >= 0 && targetOrEnvLaunchesWish(words, targetIdx);
}

function scriptBufferLaunchesWish(headBytes: Buffer): boolean {
  if (headBytes.includes(0)) return false;
  const normalized = headBytes.toString("utf8").replace(/\r\n/gu, "\n");
  const firstNewline = normalized.indexOf("\n");
  const firstLine = firstNewline >= 0 ? normalized.slice(0, firstNewline) : normalized;
  if (shebangLaunchesWish(firstLine)) return true;
  return splitShellCommands(normalized).some(shellCommandExecsWish);
}

async function isExecutableFile(candidatePath: string): Promise<boolean> {
  try {
    const info = await stat(candidatePath);
    if (!info.isFile()) return false;
    await access(candidatePath, fsConstants.X_OK);
    return true;
  } catch (err: unknown) {
    if (isErrnoException(err)) return false;
    throw err;
  }
}

async function readScriptOpeningBytes(
  filePath: string,
): Promise<{ readonly ok: true; readonly bytes: Buffer } | { readonly ok: false; readonly reason: "unreadable" }> {
  let fileHandle;
  try {
    fileHandle = await open(filePath, "r");
  } catch (err: unknown) {
    if (isErrnoException(err)) return { ok: false, reason: "unreadable" };
    throw err;
  }
  try {
    const buf = Buffer.alloc(SCRIPT_HEAD_BYTES);
    const { bytesRead } = await fileHandle.read(buf, 0, SCRIPT_HEAD_BYTES, 0);
    return { ok: true, bytes: buf.subarray(0, bytesRead) };
  } catch (err: unknown) {
    if (isErrnoException(err)) return { ok: false, reason: "unreadable" };
    throw err;
  } finally {
    await fileHandle.close();
  }
}

async function classifyExternalGitSubcommand(
  cmd: string,
  execDir: string,
  pathDirs: readonly string[],
): Promise<{ readonly kind: "run" } | { readonly kind: "skip"; readonly reason: GitSubcommandSkipReason }> {
  const dashedName = `git-${cmd}`;
  const execCandidate = join(execDir, dashedName);
  if (await isExecutableFile(execCandidate)) {
    const head = await readScriptOpeningBytes(execCandidate);
    if (!head.ok) return { kind: "skip", reason: head.reason };
    if (scriptBufferLaunchesWish(head.bytes)) return { kind: "skip", reason: "wish" };
    return { kind: "run" };
  }
  for (const dir of pathDirs) {
    if (await isExecutableFile(join(dir, dashedName))) {
      return { kind: "skip", reason: "external" };
    }
  }
  return { kind: "skip", reason: "missing" };
}

// 等全部结束才返回；有失败就抛时间上最先发生的那个原错误对象。
// 不用 Promise.all 直接等：它一遇失败就抛，其余子进程还在跑，调用方收尾删目录时会撞上它们的写入。
async function awaitAllThenThrowFirst<const P extends readonly Promise<unknown>[]>(
  pending: P,
): Promise<{ -readonly [K in keyof P]: Awaited<P[K]> }> {
  const failures: unknown[] = [];
  for (const one of pending) {
    void one.catch((error: unknown) => {
      failures.push(error);
    });
  }
  await Promise.allSettled(pending);
  if (failures.length > 0) throw failures[0];
  return Promise.all(pending);
}

export async function runPool<T, R>(
  items: readonly T[],
  concurrency: number,
  task: (item: T) => Promise<R>,
): Promise<readonly R[]> {
  const out = new Array<R>(items.length);
  let cursor = 0;
  let failed = false;
  const runWorker = async (): Promise<void> => {
    while (!failed && cursor < items.length) {
      const index = cursor;
      cursor += 1;
      const entry = items[index];
      if (entry === undefined) break;
      try {
        out[index] = await task(entry);
      } catch (error: unknown) {
        failed = true;
        throw error;
      }
    }
  };
  const workerCount = Math.min(concurrency, items.length);
  await awaitAllThenThrowFirst(Array.from({ length: workerCount }, () => runWorker()));
  return out;
}

function formatSubcommandHelpError(
  cmd: string,
  out: GitExecResult,
  cause: Error,
): Error {
  if (out.timedOut) {
    const sigNote = out.signal !== null ? ` (signal ${out.signal})` : "";
    return new Error(
      `git ${cmd} -h timed out after ${String(GIT_PROCESS_TIMEOUT_MS)}ms${sigNote}: ${cause.message}`,
      { cause },
    );
  }
  if (out.signal !== null) {
    return new Error(
      `git ${cmd} -h terminated by signal ${out.signal}: ${cause.message}`,
      { cause },
    );
  }
  return new Error(`git ${cmd} -h failed: ${cause.message}`, { cause });
}

async function collectSingleSubcommandHelp(
  gitBin: string,
  cmd: string,
  childEnv: NodeJS.ProcessEnv,
): Promise<GitSubcommandHelpEntry> {
  const out = await invokeGitProcess(gitBin, [cmd, "-h"], childEnv);
  if (out.abnormalError !== null) {
    throw formatSubcommandHelpError(cmd, out, out.abnormalError);
  }
  return { cmd, helpText: `${out.stdout}\n${out.stderr}` };
}

export async function collectGitSubcommandHelps(
  options: CollectGitSubcommandHelpsOptions,
): Promise<CollectedGitSubcommandHelps> {
  const childEnv = buildIsolatedGitChildEnv(options.env);
  const execDir = await resolveGitExecDir(options.gitBin, childEnv);
  const [helpAllText, builtinsText, mainOthersText] = await awaitAllThenThrowFirst([
    runRequiredGitStdout(options.gitBin, ["--no-pager", "help", "-a"], childEnv),
    runRequiredGitStdout(options.gitBin, ["--list-cmds=builtins"], childEnv),
    runRequiredGitStdout(options.gitBin, ["--list-cmds=main,others,builtins"], childEnv),
  ]);

  const builtinSet = new Set(parseLineListCommands(builtinsText));
  const listed = [
    ...new Set([
      ...parseHelpAllSubcommands(helpAllText),
      ...builtinSet,
      ...parseLineListCommands(mainOthersText),
    ]),
  ].sort();

  const pathDirs = (options.env["PATH"] ?? "").split(delimiter).filter((dir) => dir.length > 0);

  const runnableCmds: string[] = [];
  const skipped: SkippedGitSubcommand[] = [];
  for (const cmd of listed) {
    if (builtinSet.has(cmd)) {
      runnableCmds.push(cmd);
      continue;
    }
    const verdict = await classifyExternalGitSubcommand(cmd, execDir, pathDirs);
    if (verdict.kind === "run") {
      runnableCmds.push(cmd);
    } else {
      skipped.push({ cmd, reason: verdict.reason });
    }
  }

  const ran = await runPool(runnableCmds, HELP_CONCURRENCY, (cmd) =>
    collectSingleSubcommandHelp(options.gitBin, cmd, childEnv),
  );
  return { listed, ran, skipped };
}
