// #1101 验收预写的辅助：沙盒、子 vitest 的起停、停在测试中途的运行、目录小工具。契约写在 test-temp-cleanup.acceptance.e2e.test.ts 文件头。
// 子 vitest 一律单独成进程组（detached），既能按标准 2 整组 kill -9，也能在测试结束时整组收掉。
// 删目录只删本文件 mkdtemp 建的、前缀核对过的路径；删之前先把里面的只读目录改回可写。
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { chmod, lstat, lutimes, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseJson } from "@orca-board/contract";
import { vi } from "vitest";
import { z } from "zod";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const VITEST_CLI = join(REPO, "node_modules", "vitest", "vitest.mjs");
const WORK_PREFIX = "orca-1101-work-";
const SHORT_PREFIX = "o1101-";
/** 子 vitest 只认名字里带它的测试文件，配置万一没换掉根目录也跑不到仓库里的测试。 */
const PROBE_TOKEN = "p1101";
const CHILD_TIMEOUT_MS = 18_000;
/** 停在中途的运行要跨好几条测试活着；兜底超时放长，测试结束时由 Scope 整组收掉。 */
const HELD_TIMEOUT_MS = 120_000;
const RUN_DIR_PREFIX = "orca-test-run-";
/** 外层（本文件所在那次运行）带进来、会让子 vitest 认错「系统临时目录」或编译缓存的变量，一律不传。 */
const DROPPED_KEYS = new Set(["TMPDIR", "TMP", "TEMP", "NODE_COMPILE_CACHE"]);

export interface Sandbox {
  /** 沙盒根：放子 vitest 的根目录、报告、信号文件。 */
  readonly work: string;
  /** 子 vitest 眼里的「真系统临时目录」S。 */
  readonly sys: string;
  /** 短 socket 目录基址（ORCA_SHORT_SOCKET_BASE_DIR）。 */
  readonly shortBase: string;
  readonly reports: string;
  readonly signals: string;
  readonly cacheDir: string;
}

export interface ChildResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly output: string;
}

export interface RunningChild {
  readonly child: ChildProcess;
  readonly closed: Promise<ChildResult>;
  /** 等输出里出现一行 `<tag> <内容>`，返回内容；子 vitest 先退出了就报错（看输出流，不按固定时长等）。 */
  readonly line: (tag: string) => Promise<string>;
}

const GROUP_WAIT_TIMEOUT_MS = 5_000;
const GROUP_WAIT_POLL_MS = 20;

function errorCode(err: unknown): unknown {
  return err instanceof Error && "code" in err ? err.code : undefined;
}

function isGone(err: unknown): boolean {
  const code = errorCode(err);
  return code === "ESRCH" || code === "ENOENT";
}

function isPerm(err: unknown): boolean {
  return errorCode(err) === "EPERM";
}

export function isGroupAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err: unknown) {
    if (isGone(err)) return false;
    // macOS 上组里只剩退了还没收走的进程时发信号会报 EPERM，等它彻底退出才算空。
    if (isPerm(err)) return true;
    throw err;
  }
}

/** 整个进程组 SIGKILL（等同 kill -9 -<pgid>）；已经没了就算了。 */
export function killGroup(run: RunningChild): void {
  const pid = run.child.pid;
  if (pid === undefined || !Number.isInteger(pid) || pid <= 1) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (err: unknown) {
    if (!isGone(err) && !isPerm(err)) throw err;
  }
}

async function waitForGroupEmpty(pid: number, timeoutMs = GROUP_WAIT_TIMEOUT_MS): Promise<void> {
  await vi.waitFor(
    () => {
      if (isGroupAlive(pid)) {
        throw new Error(`process group ${String(pid)} still alive after ${String(timeoutMs)}ms`);
      }
    },
    { timeout: timeoutMs, interval: GROUP_WAIT_POLL_MS },
  );
}

async function disposeRun(run: RunningChild): Promise<void> {
  const pid = run.child.pid;
  const stillRunning = run.child.exitCode === null && run.child.signalCode === null;
  if (stillRunning || (pid !== undefined && isGroupAlive(pid))) {
    killGroup(run);
  }
  if (pid !== undefined) {
    await waitForGroupEmpty(pid);
  }
  await run.closed;
}

async function unlockTree(dir: string): Promise<void> {
  await chmod(dir, 0o700);
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) await unlockTree(join(dir, entry.name));
  }
}

async function forceRemove(dir: string): Promise<void> {
  const name = basename(dir);
  if (!isAbsolute(dir) || !(name.startsWith(WORK_PREFIX) || name.startsWith(SHORT_PREFIX)) || !existsSync(dir)) return;
  await unlockTree(dir);
  await rm(dir, { recursive: true, force: true });
}

/** 一组沙盒和子 vitest 的收尾范围：dispose 时整组杀掉并等进程组清空，再删沙盒。 */
export class Scope {
  private readonly dirs: string[] = [];
  private readonly runs: RunningChild[] = [];

  async createSandbox(): Promise<Sandbox> {
    const work = await mkdtemp(join(tmpdir(), WORK_PREFIX));
    this.dirs.push(work);
    const shortBase = await mkdtemp(join(process.env["ORCA_SHORT_SOCKET_DIR"] ?? "/tmp", SHORT_PREFIX));
    this.dirs.push(shortBase);
    const real = realpathSync(work);
    for (const name of ["sys", "reports", "signals", "ccache"]) await mkdir(join(real, name), { mode: 0o700 });
    const at = (name: string): string => join(real, name);
    return { work: real, sys: at("sys"), shortBase: realpathSync(shortBase), reports: at("reports"), signals: at("signals"), cacheDir: at("ccache") };
  }

  track(run: RunningChild): RunningChild {
    this.runs.push(run);
    return run;
  }

  async dispose(): Promise<void> {
    const errors: unknown[] = [];
    for (const run of this.runs.splice(0)) {
      try {
        await disposeRun(run);
      } catch (err: unknown) {
        errors.push(err);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(errors, `failed to dispose ${String(errors.length)} process group(s)`);
    }
    for (const dir of this.dirs.splice(0).reverse()) await forceRemove(dir);
  }
}

/** 仓库的 vitest 配置原样拿来：根目录换到沙盒，setup 路径按仓库根解开，各 project 的单条超时放宽（小测试要在中途停住）。 */
function configSource(root: string): string {
  return [
    'import { isAbsolute, resolve } from "node:path";',
    `import repoConfig from ${JSON.stringify(join(REPO, "vitest.config.ts"))};`,
    `const repo = ${JSON.stringify(REPO)};`,
    `const here = ${JSON.stringify(root)};`,
    "const absList = (value) => [value].flat().map((item) => (typeof item === 'string' && !isAbsolute(item) ? resolve(repo, item) : item));",
    "function rebase(test) {",
    "  const next = { ...test, testTimeout: 120000 };",
    "  if (test.globalSetup !== undefined) next.globalSetup = absList(test.globalSetup);",
    "  if (test.setupFiles !== undefined) next.setupFiles = absList(test.setupFiles);",
    "  return next;",
    "}",
    "const top = repoConfig.test ?? {};",
    "const projects = (top.projects ?? []).map((item) => ({ ...item, test: rebase(item.test ?? {}) }));",
    "export default { ...repoConfig, root: here, cacheDir: resolve(here, '.vite'),",
    "  test: { ...rebase(top), dir: here, projects, coverage: { enabled: false } } };",
    "",
  ].join("\n");
}

export const lit = (value: unknown): string => JSON.stringify(value);

/** 子 vitest 里一个小测试文件的源码：统一的 import 头加上 body。 */
export function probe(...body: readonly string[]): string {
  const header = [
    'import { execFileSync } from "node:child_process";', 'import * as fs from "node:fs";', 'import { createServer } from "node:net";',
    'import { tmpdir } from "node:os";', 'import { join } from "node:path";', 'import { it } from "vitest";',
  ];
  return `${[...header, ...body].join("\n")}\n`;
}

/** 在沙盒里建一个子 vitest 的根目录：配置加若干小测试（文件名 tools/p1101-<名字>.test.ts）。 */
export async function writeChildRoot(sb: Sandbox, name: string, probes: Readonly<Record<string, string>>): Promise<string> {
  const root = join(sb.work, `root-${name}`);
  await mkdir(join(root, "tools"), { recursive: true });
  await writeFile(join(root, "vitest.config.mjs"), configSource(root), "utf8");
  for (const [file, source] of Object.entries(probes)) await writeFile(join(root, "tools", `${PROBE_TOKEN}-${file}.test.ts`), source, "utf8");
  return root;
}

/**
 * 每个子 vitest 用自己根目录下的 XDG_STATE_HOME：本机并发名额（#1067）按它找同设备名额目录，
 * 共用外层那一份时，标准 2 同时停住的几个子 vitest 会互相抢名额、后起的那个一直排队。
 * 子 vitest 的隔离 global setup 接管后仍会把它改成自己运行目录里的隔离路径，测试里看到的不受影响。
 */
function childEnv(sb: Sandbox, root: string, extra: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const kept = Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST") && !key.startsWith("ORCA_") && !DROPPED_KEYS.has(key));
  return {
    ...Object.fromEntries(kept), TMPDIR: sb.sys, TMP: sb.sys, TEMP: sb.sys, ORCA_SHORT_SOCKET_BASE_DIR: sb.shortBase,
    XDG_STATE_HOME: join(root, "xdg-state"), NO_COLOR: "1", ...extra,
  };
}

/** 直接 node vitest.mjs run（不经 pnpm），只跑 unit 这个 project、只认带 PROBE_TOKEN 的文件。 */
function startChild(scope: Scope, sb: Sandbox, root: string, extra: Readonly<Record<string, string>> = {}, timeoutMs = CHILD_TIMEOUT_MS): RunningChild {
  const args = [VITEST_CLI, "run", "--config", join(root, "vitest.config.mjs"), "--root", root, "--project", "unit", PROBE_TOKEN];
  const child = spawn(process.execPath, args, {
    cwd: root, env: childEnv(sb, root, extra), detached: true, stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs, killSignal: "SIGKILL",
  });
  let output = "";
  const waiters: Array<() => void> = [];
  const onData = (chunk: Buffer): void => {
    output += chunk.toString("utf8");
    for (const wake of waiters.splice(0)) wake();
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  const closed = new Promise<ChildResult>((done, fail) => {
    child.once("error", fail);
    child.once("close", (code, signal) => { done({ code, signal, output }); });
  });
  // 只认行首的标记、且整行已经到齐；小测试失败时 vitest 打出的源码片段里也有标记字样，但不在行首。
  const find = (tag: string): string | null => new RegExp(`^${tag} (.*)\\n`, "mu").exec(output)?.[1] ?? null;
  const line = async (tag: string): Promise<string> => {
    for (let found = find(tag); found === null; found = find(tag)) {
      const ended = await Promise.race([new Promise<null>((wake) => { waiters.push(() => { wake(null); }); }), closed]);
      if (ended !== null && find(tag) === null) {
        throw new Error(`子 vitest 没走到测试中途就退出了（退出码 ${String(ended.code)}，信号 ${String(ended.signal)}）：\n${tail(ended.output)}`);
      }
    }
    return find(tag) ?? "";
  };
  return scope.track({ child, closed, line });
}

export async function runChild(scope: Scope, sb: Sandbox, root: string, extra?: Readonly<Record<string, string>>): Promise<ChildResult> {
  return startChild(scope, sb, root, extra).closed;
}

export function tail(text: string, lines = 40): string {
  return text.split("\n").filter((line) => line.trim() !== "").slice(-lines).join("\n");
}

/** dir 下名字以 orca- 开头的条目，排好序。 */
export async function orcaEntries(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((name) => name.startsWith("orca-")).sort();
}

/** 解开符号链接后的绝对路径；路径已不存在时解开最近的已存在上级。 */
function realOf(path: string): string {
  let current = resolve(path);
  const rest: string[] = [];
  while (!existsSync(current) && dirname(current) !== current) {
    rest.unshift(basename(current));
    current = dirname(current);
  }
  return join(realpathSync(current), ...rest);
}

/** candidate 在 base 下直接一层的哪个子目录里（含它本身）；不在 base 里就是 null。 */
export function topChildOf(base: string, candidate: string | null): string | null {
  if (candidate === null || !realOf(candidate).startsWith(`${base}${sep}`)) return null;
  const first = realOf(candidate).slice(base.length + 1).split(sep)[0] ?? "";
  return first === "" ? null : join(base, first);
}

/** 从小测试报上来的路径里找它那次运行的 orca-test-run-*（S 下直接一层）。 */
export function runDirIn(sys: string, ...candidates: ReadonlyArray<string | null>): string | null {
  const tops = candidates.map((candidate) => topChildOf(sys, candidate));
  return tops.find((top) => top !== null && basename(top).startsWith(RUN_DIR_PREFIX)) ?? null;
}

export function isInside(candidate: string | null, ancestor: string): boolean {
  return candidate !== null && (realOf(candidate) === ancestor || realOf(candidate).startsWith(`${ancestor}${sep}`));
}

/** 把整棵树（目录、文件、socket，不跟符号链接）的修改时间拨回 ageMs 之前。 */
export async function backdateTree(path: string, ageMs: number): Promise<void> {
  const when = new Date(Date.now() - ageMs);
  if ((await lstat(path)).isDirectory()) {
    for (const name of await readdir(path)) await backdateTree(join(path, name), ageMs);
  }
  await lutimes(path, when, when);
}

// ---- 停在测试中途的运行（标准 2） ----

const HELD_TAG = "P1101-HELD";

/** 停在中途：建好临时目录（可选只读子目录）、在短目录里挂着 socket，跑完 leave 里另给的语句，往 fd 1 报上路径，等放行文件出现。 */
function holdProbe(release: string, locked: boolean, leave: readonly string[]): string {
  return probe(
    'it("p1101 hold: stop in the middle of a test", async () => {',
    "  const made = fs.mkdtempSync(join(tmpdir(), 'orca-probe-hold-')); fs.writeFileSync(join(made, 'note.txt'), 'x');",
    `  if (${lit(locked)}) { const ro = join(made, 'locked'); fs.mkdirSync(ro); fs.writeFileSync(join(ro, 'inside.txt'), 'x'); fs.chmodSync(ro, 0o500); }`,
    "  const socketDir = process.env.ORCA_SHORT_SOCKET_DIR; const server = socketDir === undefined ? null : createServer();",
    "  if (server !== null) await new Promise((ok, bad) => { server.once('error', bad); server.listen(join(socketDir, 'hold.sock'), ok); });",
    ...leave,
    "  const seen = { tmpdir: tmpdir(), home: process.env.HOME ?? null, socketDir: socketDir ?? null, made };",
    `  fs.writeSync(1, ${lit(`${HELD_TAG} `)} + JSON.stringify(seen) + "\\n");`,
    `  while (!fs.existsSync(${lit(release)})) await new Promise((ok) => setTimeout(ok, 25));`,
    "  if (server !== null) await new Promise((ok) => server.close(ok));",
    "});",
  );
}

const HoldReportSchema = z.object({ tmpdir: z.string(), home: z.string().nullable(), socketDir: z.string().nullable(), made: z.string() });

export interface Held {
  readonly run: RunningChild;
  readonly runDir: string | null;
  readonly shortDir: string | null;
  readonly made: string;
  readonly release: string;
}

/** 起一次停在测试中途的运行，等它报上自己的运行目录、短 socket 目录和建的目录；leave 是停住之前在那条测试里多跑的语句。 */
export async function startHeld(scope: Scope, sb: Sandbox, role: string, locked: boolean, leave: readonly string[] = []): Promise<Held> {
  const release = join(sb.signals, `${role}.release`);
  const root = await writeChildRoot(sb, role, { [`hold-${role}`]: holdProbe(release, locked, leave) });
  const run = startChild(scope, sb, root, {}, HELD_TIMEOUT_MS);
  const seen = parseJson(await run.line(HELD_TAG), HoldReportSchema);
  return { run, runDir: runDirIn(sb.sys, seen.tmpdir, seen.home), shortDir: topChildOf(sb.shortBase, seen.socketDir), made: seen.made, release };
}

export async function releaseHeld(held: Held): Promise<ChildResult> {
  await writeFile(held.release, "go", "utf8");
  return held.run.closed;
}

export function stateOf(path: string | null): string {
  if (path === null) return "没登记";
  return existsSync(path) ? "还在" : "已删";
}

/** 把一次运行的运行目录和短 socket 目录整棵拨老。 */
export async function backdateRun(held: Held, ageMs: number): Promise<void> {
  for (const dir of [held.runDir, held.shortDir]) {
    if (dir !== null) await backdateTree(dir, ageMs);
  }
}

// ---- 不属于任何一次子 vitest 运行的旁人 ----

export interface Leftovers {
  readonly dirs: readonly string[];
  readonly files: readonly string[];
}

const STRANGER = [
  "const fs = require('node:fs'); const { dirs, files } = JSON.parse(process.argv[1]);",
  "for (const dir of dirs) fs.mkdirSync(dir); for (const file of files) fs.writeFileSync(file, 'x');",
  "process.stdout.write(String(process.pid));",
].join(" ");

/** 起一个跟各次子 vitest 都没有父子关系的进程，建好这些目录和文件就退出；返回它的进程号（返回时已经退出）。 */
export async function strangerLeaves(left: Leftovers): Promise<number> {
  const { stdout } = await promisify(execFile)(process.execPath, ["-e", STRANGER, JSON.stringify(left)]);
  return Number(stdout);
}

/** 只跑一次、给同一组里几条测试共用的现场。 */
export function once<T>(make: () => Promise<T>): () => Promise<T> {
  let made: Promise<T> | null = null;
  return () => (made ??= make());
}
