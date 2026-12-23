// #216 验收（第 7 条，按 #280 收紧范围）：经 PATH 找到的 git、gh 碰交办人那份的范围。
// 允许：只读配置目录里的账号级文件（私人词 gitleaks-private.toml、release-keys/），
// 以及解析这些路径时顺路看一眼配置目录本身的元数据（stat、access、readlink）。
// 违反：读写数据目录、状态目录或单元文件里的任何东西（含看元数据）；
// 读写配置目录里任何别的东西（config.toml、owner-credential.json……）；
// 在那三个目录里写任何东西（包括账号级文件）。
// 只记路径和系统调用名，不读、不打印交办人那份文件的内容；报错里家目录写成 ~。
import { spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { userInfo } from "node:os";
import { delimiter, isAbsolute, join, posix } from "node:path";

const TOOLS = ["git", "gh"] as const;
const MAX_SCRIPT_BYTES = 1024 * 1024;

const HOME = userInfo().homedir;
const CONFIG_ROOT = join(HOME, ".config/orca-board");
const DATA_ROOT = join(HOME, ".local/share/orca-board");
const STATE_ROOT = join(HOME, ".local/state/orca-board");
const OWNER_ROOTS = [CONFIG_ROOT, DATA_ROOT, STATE_ROOT] as const;
const OWNER_UNIT_FILE = join(HOME, ".config/systemd/user/orca-board.service");

const PRIVATE_GITLEAKS = join(CONFIG_ROOT, "gitleaks-private.toml");
const RELEASE_KEYS = join(CONFIG_ROOT, "release-keys");
const ANCESTORS_OF_ALLOWED = new Set([CONFIG_ROOT]);

const METADATA_SYSCALLS = new Set(
  "stat stat64 lstat lstat64 newfstatat fstatat64 statx access faccessat faccessat2 readlink readlinkat statfs statfs64".split(" "),
);
const WRITE_SYSCALLS = new Set(
  [
    "creat mkdir mkdirat rmdir unlink unlinkat rename renameat renameat2 link linkat symlink symlinkat",
    "chmod fchmodat fchmodat2 chown chown32 lchown lchown32 fchownat truncate truncate64",
    "utime utimes utimensat futimesat setxattr lsetxattr setxattrat removexattr lremovexattr removexattrat",
    "mknod mknodat mount umount2 swapon swapoff acct chroot pivot_root inotify_add_watch fanotify_mark",
  ]
    .join(" ")
    .split(" "),
);
const OPEN_SYSCALLS = new Set(["open", "openat", "openat2", "open_by_handle_at"]);
const OPEN_WRITE_FLAGS = /\b(?:O_WRONLY|O_RDWR|O_CREAT|O_TRUNC|O_APPEND|O_TMPFILE)\b/u;
const EXEC_SYSCALLS = new Set(["execve", "execveat"]);

function tilde(path: string): string {
  return path === HOME || path.startsWith(`${HOME}/`) ? `~${path.slice(HOME.length)}` : path;
}

function isSameOrInside(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

function inOwnerScope(path: string): boolean {
  return path === OWNER_UNIT_FILE || OWNER_ROOTS.some((root) => isSameOrInside(path, root));
}

function isAllowedOwnerRead(path: string): boolean {
  return path === PRIVATE_GITLEAKS || isSameOrInside(path, RELEASE_KEYS);
}

function errorCode(err: unknown): unknown {
  return err instanceof Error && "code" in err ? err.code : null;
}

function findOnPath(name: string, pathValue: string): string | null {
  for (const dir of pathValue.split(delimiter)) {
    if (dir === "" || !isAbsolute(dir)) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return realpathSync(candidate);
    } catch (err: unknown) {
      const code = errorCode(err);
      if (code !== "ENOENT" && code !== "EACCES" && code !== "ENOTDIR") throw err;
    }
  }
  return null;
}

/** 文本脚本（#! 开头、不太大）的内容；二进制程序返回 null。 */
function scriptText(file: string): string | null {
  const size = statSync(file).size;
  if (size > MAX_SCRIPT_BYTES) return null;
  const buf = Buffer.alloc(size);
  const fd = openSync(file, "r");
  try {
    readSync(fd, buf, 0, size, 0);
  } finally {
    closeSync(fd);
  }
  return buf.subarray(0, 2).toString("latin1") === "#!" ? buf.toString("utf8") : null;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** 静态：经 PATH 找到的 git、gh（文本脚本）里写到的交办人那份路径，不在允许范围里的都列出来。 */
export function staticViolations(pathValue: string): string[] {
  const found: string[] = [];
  const scope = [...OWNER_ROOTS, OWNER_UNIT_FILE].map(escapeRegExp).join("|");
  // 按目录边界匹配：后跟 `/` 进入目录内部，或紧跟的不是路径名字符（POSIX 可移植文件名字符），
  // 避免把 orca-board-shims 等兄弟目录误算进 orca-board，同时拦住 `${VAR:-...}` 等各类结尾边界。
  const referenced = new RegExp(`(?:${scope})(?:/[^\\s'"\`;|&<>()$]*|(?![A-Za-z0-9._-]))`, "gu");
  for (const tool of TOOLS) {
    const file = findOnPath(tool, pathValue);
    if (file === null) continue;
    if (inOwnerScope(file)) {
      found.push(`${tool} 是交办人那份目录里的 ${tilde(file)}`);
      continue;
    }
    const text = scriptText(file);
    if (text === null) continue;
    for (const match of text.matchAll(referenced)) {
      const path = posix.normalize(match[0]).replace(/\/+$/u, "");
      if (!isAllowedOwnerRead(path)) found.push(`${tool} 会碰 ${tilde(path)}`);
    }
  }
  return [...new Set(found)];
}

const SIMPLE_ESCAPES: Readonly<Record<string, number>> = { n: 10, t: 9, r: 13, v: 11, f: 12, '"': 34, "\\": 92 };

/** strace 字符串里的 \" \\ \n \NNN \xHH 还原成原文。 */
function unescapeStraceString(raw: string): string {
  const bytes: number[] = [];
  const re = /\\(?:([0-7]{1,3})|x([0-9a-fA-F]{1,2})|(.))|([^\\]+)/gsu;
  for (const m of raw.matchAll(re)) {
    if (m[4] !== undefined) bytes.push(...Buffer.from(m[4], "utf8"));
    else if (m[1] !== undefined) bytes.push(Number.parseInt(m[1], 8));
    else if (m[2] !== undefined) bytes.push(Number.parseInt(m[2], 16));
    else bytes.push(SIMPLE_ESCAPES[m[3] ?? ""] ?? (m[3] ?? "").charCodeAt(0));
  }
  return Buffer.from(bytes).toString("utf8");
}

interface TraceAccess {
  readonly syscall: string;
  readonly path: string;
  readonly write: boolean;
}

/**
 * 一个系统调用参数里碰到的路径：绝对路径照用；相对路径接在它前面那个 fd（strace -y 解出的路径）后面；
 * 后面没跟路径的 fd 本身也算碰到（比如 utimensat(fd, NULL)）。AT_FDCWD 本身（当前目录）不算。
 */
function argPaths(syscall: string, argsText: string): string[] {
  const paths: string[] = [];
  const token = /(AT_FDCWD|-?\d+)<((?:[^>\\]|\\.)*)>|"((?:[^"\\]|\\.)*)"/gu;
  const state: { base: string | null; baseIsCwd: boolean; strings: number } = { base: null, baseIsCwd: false, strings: 0 };
  const flushBase = (): void => {
    if (state.base !== null && !state.baseIsCwd) paths.push(state.base);
    state.base = null;
  };
  for (const m of argsText.matchAll(token)) {
    if (m[3] === undefined) {
      flushBase();
      state.base = unescapeStraceString(m[2] ?? "");
      state.baseIsCwd = m[1] === "AT_FDCWD";
      continue;
    }
    if (EXEC_SYSCALLS.has(syscall) && state.strings >= 1) break; // execve 只看要跑的文件，不看 argv。
    state.strings += 1;
    const value = unescapeStraceString(m[3]);
    if (value.startsWith("/")) paths.push(value);
    else if (state.base !== null) paths.push(value === "" ? state.base : posix.join(state.base, value));
    state.base = null;
  }
  flushBase();
  return paths;
}

/** 解析一行 strace -y 输出（-ff 每个进程一个文件，没有 unfinished/resumed），列出这行碰到的路径。 */
function accessesOfLine(line: string): TraceAccess[] {
  const head = /^(\w+)\(/u.exec(line);
  if (head === null) return [];
  const syscall = head[1] ?? "";
  const returnAt = line.lastIndexOf(") = ");
  const argsText = line.slice(head[0].length, returnAt === -1 ? undefined : returnAt);
  const write = WRITE_SYSCALLS.has(syscall) || (OPEN_SYSCALLS.has(syscall) && OPEN_WRITE_FLAGS.test(argsText));
  const paths = argPaths(syscall, argsText);
  const returned = returnAt === -1 ? null : /^-?\d+<((?:[^>\\]|\\.)*)>/u.exec(line.slice(returnAt + 4));
  if (returned !== null) paths.push(unescapeStraceString(returned[1] ?? ""));
  return paths.map((path) => ({ syscall, path: posix.normalize(path).replace(/(?<=.)\/+$/u, ""), write }));
}

function isTraceViolation(access: TraceAccess): boolean {
  if (!inOwnerScope(access.path)) return false;
  if (access.write) return true;
  if (isAllowedOwnerRead(access.path)) return false;
  return !(ANCESTORS_OF_ALLOWED.has(access.path) && METADATA_SYSCALLS.has(access.syscall));
}

/** 读 strace -ff 跟踪目录里的每个进程输出文件，返回碰交办人那份的违规说明。 */
export function violationsInTrace(traceDir: string, label: string): string[] {
  const lines = readdirSync(traceDir).flatMap((name) => readFileSync(join(traceDir, name), "utf8").split("\n"));
  return lines
    .flatMap(accessesOfLine)
    .filter(isTraceViolation)
    .map((a) => `${label}：${a.syscall}${a.write ? "（写）" : ""} ${tilde(a.path)}`);
}

/** 本机能用的 strace（能 ptrace 子进程）；没有或用不了返回 null。 */
export function usableStrace(pathValue: string): string | null {
  const strace = findOnPath("strace", pathValue);
  if (strace === null) return null;
  const probe = spawnSync(strace, ["-f", "-qq", "-o", "/dev/null", process.execPath, "-e", "0"], { timeout: 15_000 });
  return probe.status === 0 ? strace : null;
}

export interface TracedToolRuns {
  /** 没跑成的步骤（测试场景没走到替身，结论不算数）。 */
  readonly failures: string[];
  readonly violations: string[];
}

/**
 * 实跑：在 scratchRoot 下经 PATH 跑 git（--version、建裸库、建库、提交、推到裸库）和 gh --version，
 * 用 strace 跟踪它们和所有子孙进程按文件名做的系统调用，列出碰交办人那份的违规。
 */
export function traceToolRuns(strace: string, pathValue: string, scratchRoot: string): TracedToolRuns {
  const root = mkdtempSync(join(scratchRoot, "run-"));
  const work = join(root, "work");
  mkdirSync(work);
  const steps: (readonly [string, string, readonly string[]])[] = [];
  if (findOnPath("git", pathValue) !== null) {
    steps.push(
      ["git --version", root, ["git", "--version"]],
      ["git init --bare", root, ["git", "init", "-q", "--bare", "remote.git"]],
      ["git init", work, ["git", "init", "-q"]],
      ["git commit", work, ["git", "commit", "-q", "--no-gpg-sign", "--allow-empty", "-m", "orca-216"]],
      ["git push", work, ["git", "push", "-q", join(root, "remote.git"), "HEAD:refs/heads/main"]],
    );
  }
  if (findOnPath("gh", pathValue) !== null) steps.push(["gh --version", root, ["gh", "--version"]]);
  const failures: string[] = [];
  const violations: string[] = [];
  const toolEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: pathValue,
    GIT_AUTHOR_NAME: "orca-test",
    GIT_AUTHOR_EMAIL: "orca-test@example.invalid",
    GIT_COMMITTER_NAME: "orca-test",
    GIT_COMMITTER_EMAIL: "orca-test@example.invalid",
  };
  steps.forEach(([label, cwd, argv], i) => {
    const traceDir = join(root, `trace-${String(i)}`);
    mkdirSync(traceDir);
    const args = ["-f", "-ff", "-qq", "-y", "-s", "4096", "-e", "trace=%file", "-o", join(traceDir, "t"), "--", ...argv];
    const r = spawnSync(strace, args, { cwd, env: toolEnv, encoding: "utf8" });
    if (r.status !== 0) failures.push(`${label} 没跑成（${String(r.status)}）：${r.stderr}`);
    violations.push(...violationsInTrace(traceDir, label));
  });
  return { failures, violations: [...new Set(violations)] };
}

/** 测试进程起的子进程里看到的 PATH。 */
export function childProcessPath(): string {
  const r = spawnSync(process.execPath, ["-e", "process.stdout.write(process.env.PATH ?? '')"], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`子进程没跑成：${r.stderr}`);
  return r.stdout;
}
