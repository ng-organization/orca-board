// #845 验收预写的共用夹具：在临时目录复制一份干净仓库（git 跟踪文件 + 未忽略的新文件，node_modules 软链回真仓库），
// 用 NODE_OPTIONS --import 给子进程挂一个探针：凡是 eslint 命令行进程，都把参数记进日志；
// 按模式直接以 0 / 1 退出（模拟批次通过 / 失败，不真跑全仓 lint），或放行真跑。
// 跑法与 pnpm run lint 相同：读副本 package.json 的 scripts.lint，在 sh 里执行，PATH 前置 node_modules/.bin。
import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, matchesGlob, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";

export const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const RUN_TIMEOUT_MS = 17_000;
let runCounter = 0;
const COPY_GIT_CONFIG = "\n[core]\n\tcompression = 0\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n";
const ISOLATED_COPY_GIT_ENV_KEYS: ReadonlySet<string> = new Set([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_PREFIX",
  "GIT_WORK_TREE",
]);
const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--max-warnings", "-c", "--config", "-f", "--format", "-o", "--output-file", "--ext", "--ignore-pattern", "--rule",
  "--parser", "--parser-options", "--plugin", "--cache-location", "--cache-strategy", "--global", "--concurrency",
  "--flag", "--report-unused-disable-directives-severity", "--suppressions-location",
]);

const PROBE_SOURCE = `import { appendFileSync, closeSync, openSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isMainThread } from "node:worker_threads";
const UTILITY = new Set(["--print-config", "--help", "-h", "--version", "-v", "--env-info", "--init", "--inspect-config", "--mcp"]);
let entry = process.argv[1] ?? "";
try { entry = realpathSync(entry); } catch { entry = String(entry); }
const args = process.argv.slice(2);
const isLintRun = isMainThread && /[\\\\/]eslint[\\\\/]bin[\\\\/]eslint\\.js$/u.test(entry) && !args.some((a) => UTILITY.has(a.split("=")[0]));
const claim = (name) => { try { closeSync(openSync(join(process.env.LINT_PROBE_DIR, name), "wx")); return true; } catch { return false; } };
if (isLintRun) {
  appendFileSync(process.env.LINT_PROBE_LOG, JSON.stringify({ pid: process.pid, cwd: process.cwd(), args }) + "\\n");
  const mode = process.env.LINT_PROBE_MODE;
  if (mode === "pass") process.exit(0);
  if (mode === "fail-first") process.exit(claim("first") ? 1 : 0);
  if (mode === "fail-second") process.exit(claim("first") ? 0 : (claim("second") ? 1 : 0));
}
`;

const ProbeLineSchema = z.object({ pid: z.number(), cwd: z.string(), args: z.array(z.string()) });
const PackageSchema = z.object({ scripts: z.record(z.string(), z.string()) });

export type ProbeMode = "pass" | "fail-first" | "fail-second" | "real";

export interface EslintRun {
  readonly pid: number;
  readonly args: readonly string[];
  /** 相对副本根目录的目标（文件、目录或通配） */
  readonly targets: readonly string[];
  readonly ignorePatterns: readonly string[];
}

export interface LintRunResult {
  readonly exitCode: number | null;
  readonly output: string;
  readonly eslintRuns: readonly EslintRun[];
}

export interface RepoCopy {
  readonly root: string;
  readonly files: readonly string[];
  readonly probeDir: string;
}

function buildReadOnlyRealRepoEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
}

function buildIsolatedCopyGitEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !ISOLATED_COPY_GIT_ENV_KEYS.has(key)),
  );
}

function listRepoFiles(): string[] {
  const res = spawnSync("git", ["--no-optional-locks", "ls-files", "-z", "-co", "--exclude-standard"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: buildReadOnlyRealRepoEnv(),
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`git ls-files 失败：${res.stderr}`);
  }
  return res.stdout.split("\0").filter((file) => file.length > 0);
}

function resolveRealRepoObjectsDir(): string {
  const res = spawnSync("git", ["--no-optional-locks", "rev-parse", "--path-format=absolute", "--git-path", "objects"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: buildReadOnlyRealRepoEnv(),
  });
  if (res.status !== 0) {
    throw new Error(`git rev-parse objects 失败：${res.stderr}`);
  }
  const raw = res.stdout.replace(/\r?\n$/u, "");
  if (raw.length === 0) {
    throw new Error("git rev-parse objects 返回空路径");
  }
  return resolve(REPO_ROOT, raw);
}

function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
      return false;
    }
    throw error;
  }
}

function formatAlternatesLine(objectsDir: string): string {
  if (!/^[#"]|[\r\n]/u.test(objectsDir)) {
    return `${objectsDir}\n`;
  }
  const escaped = objectsDir
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")
    .replaceAll("\t", "\\t");
  return `"${escaped}"\n`;
}

function copyRepoFiles(root: string, files: readonly string[]): void {
  const createdDirs = new Set<string>([root]);
  for (const file of files) {
    const dest = join(root, file);
    const dir = dirname(dest);
    if (!createdDirs.has(dir)) {
      mkdirSync(dir, { recursive: true });
      createdDirs.add(dir);
    }
    copyFileSync(join(REPO_ROOT, file), dest);
  }
}

function initCopyGitRepo(root: string, realObjectsDir: string): void {
  const init = spawnSync("git", ["init", "-q", "-b", "main", "--template="], {
    cwd: root,
    encoding: "utf8",
    env: buildIsolatedCopyGitEnv(),
  });
  if (init.status !== 0) {
    throw new Error(`副本 git init 失败：${init.stderr}`);
  }
  mkdirSync(join(root, ".git", "info"), { recursive: true });
  writeFileSync(join(root, ".git", "info", "exclude"), "/node_modules\n", "utf8");
  appendFileSync(join(root, ".git", "config"), COPY_GIT_CONFIG, "utf8");
  if (isExistingDirectory(realObjectsDir)) {
    mkdirSync(join(root, ".git", "objects", "info"), { recursive: true });
    writeFileSync(join(root, ".git", "objects", "info", "alternates"), formatAlternatesLine(realObjectsDir), "utf8");
  }
}

export function syncCopyIndex(root: string): void {
  const res = spawnSync("git", ["add", "-A"], {
    cwd: root,
    encoding: "utf8",
    env: buildIsolatedCopyGitEnv(),
  });
  if (res.status !== 0) {
    throw new Error(`副本 git add 失败：${res.stderr}`);
  }
}

export function createRepoCopy(): RepoCopy {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-lint-batches-repo-")));
  const probeDir = realpathSync(mkdtempSync(join(tmpdir(), "orca-lint-batches-probe-")));
  const realObjectsDir = resolveRealRepoObjectsDir();
  const files = listRepoFiles().filter((file) => isRegularFile(join(REPO_ROOT, file)));
  copyRepoFiles(root, files);
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"), "dir");
  writeFileSync(join(probeDir, "probe.mjs"), PROBE_SOURCE, "utf8");
  initCopyGitRepo(root, realObjectsDir);
  syncCopyIndex(root);
  return { root, files, probeDir };
}

export function removeRepoCopy(copy: RepoCopy | undefined): void {
  if (copy === undefined) return;
  rmSync(copy.root, { recursive: true, force: true });
  rmSync(copy.probeDir, { recursive: true, force: true });
}

export function writeCopyFile(copy: RepoCopy, file: string, content: string): void {
  mkdirSync(dirname(join(copy.root, file)), { recursive: true });
  writeFileSync(join(copy.root, file), content, "utf8");
}

function toRepoRelative(root: string, cwd: string, target: string): string {
  const abs = isAbsolute(target) ? target : resolve(cwd, target);
  return relative(root, abs).split("\\").join("/");
}

function parseEslintRun(root: string, line: string): EslintRun {
  const { pid, cwd, args } = parseJson(line, ProbeLineSchema);
  const targets: string[] = [];
  const ignorePatterns: string[] = [];
  let positionalOnly = false;
  for (let idx = 0; idx < args.length; idx += 1) {
    const arg = args[idx] ?? "";
    if (positionalOnly || !arg.startsWith("-")) {
      targets.push(toRepoRelative(root, cwd, arg));
    } else if (arg === "--") {
      positionalOnly = true;
    } else if (VALUE_FLAGS.has(arg)) {
      if (arg === "--ignore-pattern") ignorePatterns.push(args[idx + 1] ?? "");
      idx += 1;
    } else if (arg.startsWith("--ignore-pattern=")) {
      ignorePatterns.push(arg.slice("--ignore-pattern=".length));
    }
  }
  return { pid, args, targets, ignorePatterns };
}

function readEslintRuns(copy: RepoCopy, logPath: string): EslintRun[] {
  const raw = readFileSync(logPath, "utf8");
  return raw.split("\n").filter((line) => line.length > 0).map((line) => parseEslintRun(copy.root, line));
}

const GLOB_META_RE = /[*?[{]|[@+!]\(/u;
const NON_CANONICAL_PATH_RE = /\\|\/\/|(?:^|\/)\.\.?(?:\/|$)|\/$/u;

function patternCovers(pattern: string, file: string): boolean {
  if (pattern === "" || pattern === ".") return true;
  if (file === pattern || file.startsWith(`${pattern}/`)) return true;
  // 纯字面量且路径规范时，matchesGlob 语义等价于上面的等值/前缀判断，跳过以避免重复编译 glob
  if (!GLOB_META_RE.test(pattern) && !NON_CANONICAL_PATH_RE.test(pattern) && !NON_CANONICAL_PATH_RE.test(file)) {
    return false;
  }
  return matchesGlob(file, pattern) || matchesGlob(file, `${pattern}/**`);
}

/** 文件是否落在某个 eslint 批次的目标里（且没被该批 --ignore-pattern 排除） */
export function isCoveredByRuns(runs: readonly EslintRun[], file: string): boolean {
  return runs.some(
    (run) => run.targets.some((target) => patternCovers(target, file)) && !run.ignorePatterns.some((pattern) => patternCovers(pattern, file)),
  );
}

export function hasMaxWarningsZero(args: readonly string[]): boolean {
  const idx = args.indexOf("--max-warnings");
  return args.includes("--max-warnings=0") || (idx >= 0 && args[idx + 1] === "0");
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error: unknown) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
  }
}

/** 照 pnpm run lint [-- 参数] 的方式在副本里跑 package.json 的 scripts.lint */
export function runLintScript(copy: RepoCopy, mode: ProbeMode, extraArgs: readonly string[]): Promise<LintRunResult> {
  const lint = parseJson(readFileSync(join(copy.root, "package.json"), "utf8"), PackageSchema).scripts["lint"] ?? "";
  runCounter += 1;
  const logPath = join(copy.probeDir, `runs-${String(runCounter)}.jsonl`);
  rmSync(join(copy.probeDir, "first"), { force: true });
  rmSync(join(copy.probeDir, "second"), { force: true });
  writeFileSync(logPath, "", "utf8");
  const nodeOptions = `${process.env["NODE_OPTIONS"] ?? ""} --import=${pathToFileURL(join(copy.probeDir, "probe.mjs")).href}`.trim();
  const passArgs = extraArgs.length > 0 ? ["--", ...extraArgs] : [];
  const child = spawn("sh", ["-c", `${lint} "$@"`, "sh", ...passArgs], {
    cwd: copy.root,
    detached: true,
    env: {
      ...process.env,
      PATH: `${join(copy.root, "node_modules", ".bin")}:${process.env["PATH"] ?? ""}`,
      NODE_OPTIONS: nodeOptions,
      LINT_PROBE_LOG: logPath,
      LINT_PROBE_DIR: copy.probeDir,
      LINT_PROBE_MODE: mode,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const chunks: string[] = [];
  child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));
  const timeout = AbortSignal.timeout(RUN_TIMEOUT_MS);
  const onTimeout = (): void => {
    chunks.push(`\n[验收夹具] 超过 ${String(RUN_TIMEOUT_MS)}ms 未结束，已强杀整组进程\n`);
    killGroup(child.pid);
  };
  timeout.addEventListener("abort", onTimeout, { once: true });
  return new Promise<LintRunResult>((resolvePromise, rejectPromise) => {
    child.on("error", rejectPromise);
    child.on("close", (code) => {
      timeout.removeEventListener("abort", onTimeout);
      killGroup(child.pid);
      resolvePromise({ exitCode: code, output: chunks.join(""), eslintRuns: readEslintRuns(copy, logPath) });
    });
  });
}
