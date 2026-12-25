/**
 * #1067 验收测试的沙箱与小测试夹具（只看外部行为：文件、进程、输出、退出码）。
 *
 * 每次用例建一个 mkdtemp 工作区，里面放：
 * - 从零拼的子进程环境：HOME、XDG 目录、XDG_RUNTIME_DIR、TMPDIR、ORCA_HOME 都在工作区里，DBUS_SESSION_BUS_ADDRESS 指到不存在的地址，
 *   PATH 最前面是一律答「连不上」的假 systemctl、launchctl、loginctl。本机模式不带任何 CI 运行变量（GITHUB_RUN_ID 等一个不带），
 *   CI 模式另加 CI、GITHUB_ACTIONS、GITHUB_RUN_ID 等真实 CI 才有的变量。
 * - 子 vitest 用的配置：原样导入仓库的 vitest.config.ts（它顶层做的事照做），只把根目录换成工作区、相对路径的
 *   setupFiles 和 globalSetup 按仓库根解开，再加一个只记录「每个测试文件所在工程的 maxWorkers」的报告器。
 * - 名字带 probe-1067-<套>- 的小测试：开跑时写 started 标记（进程号、VITEST_POOL_ID、时间），按要求停住，结束时写 finished 标记。
 *
 * 每一套都经仓库真实入口 `pnpm test` 起（cwd 是仓库根），只跑这一套的小测试、只跑 unit 工程。
 * 按文件数要名额的验收（test-concurrency.file-count.acceptance.e2e.test.ts）另用到：点名文件和加参数（StartOptions）、
 * 别的工程的小测试（addProbes 的 project）、名额账（readLeaseSlots）、测试里再起一层子 vitest（addNestedProbe）。
 * 子进程单独成进程组（`pnpm` 另开的 `vitest` 进程组号由配置加载时记进 signals/groups，记在导入仓库配置之前），
 * 收尾时先放行全部小测试、等主进程退出，再把记下的全部进程组（连同 addNestedProbe 带出的里层工作区记下的）停掉并等空
 * （macOS 上 EPERM 视为组未空继续等）。有组停不空就直接报错、目录留着；都空了才删目录，只删 mkdtemp 返回、前缀核对过的路径。
 */
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { parseJson } from "@orca-board/contract";
import { resolveRuntimePaths } from "@orca-board/host-runtime";
import { parse as parseToml } from "smol-toml";
import { vi } from "vitest";
import { z } from "zod";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
/** 仓库默认配置文件（默认值跟着仓库走）。 */
export const DEFAULT_CONFIG_FILE = join(REPO_ROOT, "tools", "testing", "test-concurrency", "test-concurrency.toml");
/** 本机覆盖文件名：放在 resolveRuntimePaths({ env }).configDir 下。 */
export const CONFIG_FILE_NAME = "test-concurrency.toml";
const WORK_PREFIX = "orca-1067-cap-";
const PROBE_PREFIX = "probe-1067-";
/** 小测试最多停这么久就自己失败退出，免得留下孤儿进程。 */
const PROBE_HOLD_LIMIT_MS = 18_000;
const UNREACHABLE_MANAGER = "#!/bin/sh\necho 'Failed to connect to bus: No such file or directory' >&2\nexit 1\n";
const SANDBOX_DIRS = {
  HOME: "home", XDG_CONFIG_HOME: "xdg/config", XDG_DATA_HOME: "xdg/data", XDG_STATE_HOME: "xdg/state",
  XDG_CACHE_HOME: "xdg/cache", XDG_RUNTIME_DIR: "run", TMPDIR: "tmp", ORCA_HOME: "orca-home",
} as const;
/** 真实 GitHub Actions 机器上才有的变量（`pnpm test` 在本机也会注入 CI=true、GITHUB_ACTIONS=true，光看这两个分不出真 CI）。 */
const REAL_CI_VARS = {
  CI: "true", GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "99999", GITHUB_RUN_ATTEMPT: "1", GITHUB_WORKFLOW: "ci",
} as const;

/** 再起一层的小测试最多等里层这么久（比里层小测试自己失败退出的时间长）。 */
const NESTED_LIMIT_MS = 60_000;

/** 小测试怎么停：等放行文件、等同套几个都开跑、或不停。 */
export type ProbeHold = { readonly kind: "release" } | { readonly kind: "barrier"; readonly count: number } | { readonly kind: "none" };

export interface Workspace {
  readonly root: string;
  readonly signals: string;
  readonly localEnv: Readonly<Record<string, string>>;
  readonly ciEnv: Readonly<Record<string, string>>;
  /** 本机覆盖文件的完整路径（按 resolveRuntimePaths 对本机模式环境算出的 configDir）。 */
  readonly overrideFile: string;
  readonly scrub: (text: string) => string;
  readonly suites: Suite[];
  /** addNestedProbe 从这里带出去的里层工作区：收这一层时要一并停掉它们记下的进程组。 */
  readonly inners: Workspace[];
}

export interface Suite {
  readonly name: string;
  readonly pid: number;
  readonly exited: Promise<number | null>;
  /** 还在跑时是 undefined。 */
  readonly exitCode: () => number | null | undefined;
  /** stdout 和 stderr 合起来，工作区和仓库路径已换成占位符。 */
  readonly output: () => string;
}

export interface StartOptions {
  /** 只点名这一套里的第几个文件；不写就是这一套全部。 */
  readonly onlyIndex?: number;
  /** 另加的 vitest 参数，如 --maxWorkers。 */
  readonly args?: readonly string[];
}

export interface Mark {
  readonly name: string;
  readonly suite: string;
  readonly pid: number;
  readonly poolId: number;
  readonly at: number;
}

const MarkSchema = z.object({ pid: z.number().int(), poolId: z.number(), at: z.number() });
const LedgerSchema = z.object({ leases: z.array(z.object({ slots: z.number().int() })).default([]) });
const RunLimitsSchema = z.object({ maxWorkers: z.array(z.number()) });

function buildEnv(root: string): Record<string, string> {
  const env: Record<string, string> = Object.fromEntries(
    Object.entries(SANDBOX_DIRS).map(([key, dir]) => [key, join(root, dir)]),
  );
  env["PATH"] = [join(root, "bin"), dirname(process.execPath), process.env["PATH"] ?? "/usr/bin:/bin"].join(":");
  env["DBUS_SESSION_BUS_ADDRESS"] = `unix:path=${join(root, "run", "no-such-bus")}`;
  env["NO_COLOR"] = "1";
  env["npm_config_update_notifier"] = "false";
  return env;
}

function childConfigSource(root: string, runsDir: string, groupsDir: string): string {
  return `import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
const repoRoot = ${JSON.stringify(REPO_ROOT)};
const root = ${JSON.stringify(root)};
const runsDir = ${JSON.stringify(runsDir)};
const groupsDir = ${JSON.stringify(groupsDir)};
const pgid = execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).trim();
if (/^[0-9]+$/u.test(pgid)) {
  mkdirSync(groupsDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(groupsDir, pgid), "", "utf8");
}
// 记完组号才导入：仓库配置顶层抛错时，这一组也在账上。
const { default: repoConfig } = await import(${JSON.stringify(join(REPO_ROOT, "vitest.config.ts"))});
const base = typeof repoConfig === "function" ? await repoConfig({ command: "serve", mode: "test" }) : repoConfig;
const anchor = (entry) => (typeof entry === "string" && !isAbsolute(entry) ? resolve(repoRoot, entry) : entry);
const anchorTest = (test) => {
  const out = { ...(test ?? {}) };
  for (const key of ["setupFiles", "globalSetup"]) {
    if (out[key] !== undefined) out[key] = (Array.isArray(out[key]) ? out[key] : [out[key]]).map(anchor);
  }
  return out;
};
const recordLimits = {
  onTestRunStart(specs) {
    const bySuite = new Map();
    for (const spec of specs) {
      const suite = /^${PROBE_PREFIX}([a-z]+)-/u.exec(basename(spec.moduleId))?.[1] ?? "unknown";
      bySuite.set(suite, [...(bySuite.get(suite) ?? []), spec.project.config.maxWorkers]);
    }
    for (const [suite, maxWorkers] of bySuite) writeFileSync(join(runsDir, suite + ".json"), JSON.stringify({ maxWorkers }));
  },
};
const projects = (base.test?.projects ?? []).map((p) => (typeof p === "object" && p !== null ? { ...p, test: anchorTest(p.test) } : p));
export default {
  ...base, root, cacheDir: join(root, ".vite-cache"),
  test: { ...anchorTest(base.test), dir: root, projects, coverage: { enabled: false }, reporters: ["default", recordLimits] },
};
`;
}

function probeSource(ws: Workspace, suite: string, name: string, hold: ProbeHold): string {
  return `import { existsSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "vitest";
const signals = ${JSON.stringify(ws.signals)};
const suite = ${JSON.stringify(suite)};
const name = ${JSON.stringify(name)};
const hold = ${JSON.stringify(hold)};
const limitMs = ${String(PROBE_HOLD_LIMIT_MS)};
const mark = (kind) => {
  const file = join(signals, kind, name + ".json");
  writeFileSync(file + ".part", JSON.stringify({ pid: process.pid, poolId: Number(process.env.VITEST_POOL_ID ?? "0"), at: Date.now() }));
  renameSync(file + ".part", file);
};
const sameSuiteStarted = () => readdirSync(join(signals, "started")).filter((f) => f.startsWith(suite + "-") && f.endsWith(".json")).length;
const released = () => hold.kind === "release" ? existsSync(join(signals, "release", suite)) : hold.kind === "barrier" ? sameSuiteStarted() >= hold.count : true;
it(${JSON.stringify(`${PROBE_PREFIX}${name}`)}, async () => {
  mark("started");
  const deadline = Date.now() + limitMs;
  while (!released()) {
    if (Date.now() > deadline) throw new Error("probe " + name + " was never released (" + hold.kind + ")");
    await new Promise((done) => setTimeout(done, 20));
  }
  mark("finished");
}, limitMs + 5_000);
`;
}

export async function createWorkspace(): Promise<Workspace> {
  const rawRoot = await mkdtemp(join(tmpdir(), WORK_PREFIX));
  const root = realpathSync(rawRoot);
  const signals = join(root, "signals");
  for (const dir of ["bin", "tools", ...Object.values(SANDBOX_DIRS), ...["started", "finished", "release", "runs", "groups"].map((d) => join("signals", d))]) {
    await mkdir(join(root, dir), { recursive: true, mode: 0o700 });
  }
  for (const tool of ["systemctl", "launchctl", "loginctl"]) {
    await writeFile(join(root, "bin", tool), UNREACHABLE_MANAGER, "utf8");
    await chmod(join(root, "bin", tool), 0o755);
  }
  await writeFile(join(root, "vitest.config.mjs"), childConfigSource(root, join(signals, "runs"), join(signals, "groups")), "utf8");
  const localEnv = buildEnv(root);
  const scrub = (text: string): string =>
    text.replaceAll(root, "<work>").replaceAll(rawRoot, "<work>").replaceAll(REPO_ROOT, "<repo>");
  return {
    root, signals, localEnv, ciEnv: { ...localEnv, ...REAL_CI_VARS, RUNNER_TEMP: join(root, "tmp") },
    overrideFile: join(resolveRuntimePaths({ env: localEnv }).configDir, CONFIG_FILE_NAME), scrub, suites: [], inners: [],
  };
}

export async function writeOverride(ws: Workspace, toml: string): Promise<void> {
  await mkdir(dirname(ws.overrideFile), { recursive: true, mode: 0o700 });
  await writeFile(ws.overrideFile, `${toml}\n`, "utf8");
}

/** 建一套小测试；project 是 integration 时文件归 integration 工程，`--project unit` 会把它们筛掉。 */
export async function addProbes(
  ws: Workspace, suite: string, count: number, hold: ProbeHold, project: "unit" | "integration" = "unit",
): Promise<void> {
  const infix = project === "unit" ? "" : "integration.";
  for (let index = 1; index <= count; index += 1) {
    const name = `${suite}-${infix}${String(index)}`;
    await writeFile(join(ws.root, "tools", `${PROBE_PREFIX}${suite}-${String(index)}.${infix}test.ts`), probeSource(ws, suite, name, hold), "utf8");
  }
}

function suiteArgs(ws: Workspace, name: string, options: StartOptions): string[] {
  const filter = `${PROBE_PREFIX}${name}-${options.onlyIndex === undefined ? "" : `${String(options.onlyIndex)}.test.ts`}`;
  return ["test", "--config", join(ws.root, "vitest.config.mjs"), "--root", ws.root, "--project", "unit", ...(options.args ?? []), filter];
}

/**
 * 在 ws 里放一个小测试，它再经 `pnpm test` 起 inner 工作区的 innerSuite 那一套，等它跑完；里层退出码不是 0 就失败并带上里层输出。
 * 里层原样继承小测试自己的环境变量，只把 ORCA_HOME 换成 inner 的（里层的上限和名额账都在 inner 里）。
 */
export async function addNestedProbe(ws: Workspace, suite: string, inner: Workspace, innerSuite: string): Promise<void> {
  ws.inners.push(inner);
  await writeFile(join(ws.root, "tools", `${PROBE_PREFIX}${suite}-1.test.ts`), `import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
it(${JSON.stringify(`${PROBE_PREFIX}${suite}-nested`)}, () => {
  const env = { ...process.env, ORCA_HOME: ${JSON.stringify(inner.localEnv["ORCA_HOME"])} };
  const run = spawnSync("pnpm", ${JSON.stringify(suiteArgs(inner, innerSuite, {}))}, { cwd: ${JSON.stringify(REPO_ROOT)}, env, encoding: "utf8" });
  expect(run.status, "里层输出：" + run.stdout + run.stderr).toBe(0);
}, ${String(NESTED_LIMIT_MS)});
`, "utf8");
}

const suiteMainExited = new WeakMap<Suite, () => boolean>();

/** 经 `pnpm test` 起一套，只跑这一套的小测试。 */
export function startSuite(ws: Workspace, name: string, env: Readonly<Record<string, string>>, options: StartOptions = {}): Suite {
  const args = suiteArgs(ws, name, options);
  const child = spawn("pnpm", args, { cwd: REPO_ROOT, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  let code: number | null | undefined;
  let mainExited = false;
  const collect = (chunk: Buffer): void => {
    output += chunk.toString("utf8");
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  child.once("exit", () => {
    mainExited = true;
  });
  const exited = new Promise<number | null>((done, fail) => {
    child.once("error", (err) => {
      mainExited = true;
      fail(err);
    });
    child.once("close", (exitCode) => {
      mainExited = true;
      code = exitCode;
      done(exitCode);
    });
  });
  const pid = child.pid;
  if (pid === undefined) throw new Error(`could not start suite ${name}`);
  const suite: Suite = { name, pid, exited, exitCode: () => code, output: () => ws.scrub(output) };
  suiteMainExited.set(suite, () => mainExited);
  ws.suites.push(suite);
  return suite;
}

/** 放行某套的小测试；返回写放行文件之前的时间（小测试看到放行一定在这之后）。 */
export async function release(ws: Workspace, suite: string): Promise<number> {
  const at = Date.now();
  await writeFile(join(ws.signals, "release", suite), "go\n", "utf8");
  return at;
}

export function readMarks(ws: Workspace, kind: "started" | "finished", suite?: string): Mark[] {
  const dir = join(ws.signals, kind);
  return readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => {
      const name = file.slice(0, -".json".length);
      const raw = parseJson(readFileSync(join(dir, file), "utf8"), MarkSchema);
      return { name, suite: name.slice(0, name.indexOf("-")), ...raw };
    })
    .filter((mark) => suite === undefined || mark.suite === suite);
}

/** 本机名额账上现在每个占着名额的运行各占几个，从小到大；还没有账就是空的。 */
export function readLeaseSlots(ws: Workspace): readonly number[] {
  const file = join(resolveRuntimePaths({ env: ws.localEnv }).stateDir, "test-concurrency", "leases.toml");
  if (!existsSync(file)) return [];
  const { leases } = LedgerSchema.parse(parseToml(readFileSync(file, "utf8")));
  return leases.map((lease) => lease.slots).sort((left, right) => left - right);
}

/** 子 vitest 报告器记下的、这一套每个测试文件所在工程的 maxWorkers。 */
export function readRunLimits(ws: Workspace, suite: string): readonly number[] {
  const file = join(ws.signals, "runs", `${suite}.json`);
  return existsSync(file) ? parseJson(readFileSync(file, "utf8"), RunLimitsSchema).maxWorkers : [];
}

/** 小测试执行区间里同一时刻最多有几个在跑（同一毫秒先算结束、再算开始）。 */
export function maxOverlap(started: readonly Mark[], finished: readonly Mark[]): number {
  const endAt = new Map(finished.map((mark) => [mark.name, mark.at]));
  const events = started.flatMap((mark) => [
    { at: mark.at, delta: 1 },
    { at: endAt.get(mark.name) ?? Number.POSITIVE_INFINITY, delta: -1 },
  ]);
  events.sort((left, right) => (left.at === right.at ? left.delta - right.delta : left.at - right.at));
  let running = 0;
  let peak = 0;
  for (const event of events) {
    running += event.delta;
    peak = Math.max(peak, running);
  }
  return peak;
}

/** 某个进程和它当下所有子孙进程的进程号。 */
export async function processTree(rootPid: number): Promise<ReadonlySet<number>> {
  const { stdout } = await promisify(execFile)("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" });
  const children = new Map<number, number[]>();
  for (const line of stdout.split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/u).map(Number);
    if (pid !== undefined && ppid !== undefined && Number.isInteger(pid) && Number.isInteger(ppid)) {
      children.set(ppid, [...(children.get(ppid) ?? []), pid]);
    }
  }
  const tree = new Set<number>([rootPid]);
  const queue = [rootPid];
  for (let pid = queue.shift(); pid !== undefined; pid = queue.shift()) {
    for (const child of children.get(pid) ?? []) {
      if (!tree.has(child)) {
        tree.add(child);
        queue.push(child);
      }
    }
  }
  return tree;
}

/** 文字里有没有点名这一组进程里的任何一个进程号。 */
export function namesAnyPid(text: string, pids: ReadonlySet<number>): boolean {
  return [...pids].some((pid) => new RegExp(`(?<![0-9])${String(pid)}(?![0-9])`, "u").test(text));
}

const DISPOSE_MAIN_WAIT_MS = 2_000;
const DISPOSE_GROUP_WAIT_MS = 4_000;
const DISPOSE_POLL_INTERVAL_MS = 20;

interface GroupTarget {
  readonly pgid: number;
  readonly label: string;
}

function errorCode(err: unknown): unknown {
  return err instanceof Error && "code" in err ? err.code : undefined;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function killGroup(pgid: number): void {
  if (!Number.isInteger(pgid) || pgid <= 1) return;
  try {
    process.kill(-pgid, "SIGKILL");
  } catch (err: unknown) {
    const code = errorCode(err);
    if (code !== "ESRCH" && code !== "EPERM") throw err;
  }
}

function isGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err: unknown) {
    const code = errorCode(err);
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw err;
  }
}

function hasMainExited(suite: Suite): boolean {
  const check = suiteMainExited.get(suite);
  return check !== undefined ? check() : suite.exitCode() !== undefined;
}

function readRecordedGroups(ws: Workspace): number[] {
  const dir = join(ws.signals, "groups");
  if (!existsSync(dir)) return [];
  const pgids: number[] = [];
  for (const entry of readdirSync(dir)) {
    if (!/^[0-9]+$/u.test(entry)) continue;
    const pgid = Number(entry);
    if (Number.isInteger(pgid) && pgid > 1) pgids.push(pgid);
  }
  return pgids;
}

/** 这个工作区和它带出的各层里层工作区记下的进程组号。 */
function readNestedRecordedGroups(ws: Workspace): number[] {
  return [...readRecordedGroups(ws), ...ws.inners.flatMap(readNestedRecordedGroups)];
}

function collectGroupTargets(ws: Workspace): GroupTarget[] {
  const byPgid = new Map<number, GroupTarget>();
  for (const suite of ws.suites) {
    byPgid.set(suite.pid, {
      pgid: suite.pid,
      label: `process group ${String(suite.pid)} (suite ${suite.name})`,
    });
  }
  for (const pgid of readNestedRecordedGroups(ws)) {
    if (!byPgid.has(pgid)) {
      byPgid.set(pgid, { pgid, label: `process group ${String(pgid)} (recorded)` });
    }
  }
  return [...byPgid.values()];
}

async function waitForMainExit(suites: readonly Suite[], timeoutMs: number): Promise<void> {
  if (suites.length === 0) return;
  try {
    await vi.waitFor(
      () => {
        if (suites.some((suite) => !hasMainExited(suite))) {
          throw new Error("waiting for suite main processes to exit");
        }
      },
      { timeout: timeoutMs, interval: DISPOSE_POLL_INTERVAL_MS },
    );
  } catch (err: unknown) {
    if (err instanceof Error && err.message === "waiting for suite main processes to exit") return;
    throw err;
  }
}

async function waitForGroupEmpty(target: GroupTarget, timeoutMs: number, root: string): Promise<void> {
  await vi.waitFor(
    () => {
      if (isGroupAlive(target.pgid)) {
        throw new Error(
          `${target.label} still alive after ${String(timeoutMs)}ms; workspace kept at ${root}`,
        );
      }
    },
    { timeout: timeoutMs, interval: DISPOSE_POLL_INTERVAL_MS },
  );
}

export async function disposeWorkspace(ws: Workspace): Promise<void> {
  for (const suite of ws.suites) await release(ws, suite.name);
  await waitForMainExit(ws.suites, DISPOSE_MAIN_WAIT_MS);
  const targets = collectGroupTargets(ws);
  const errors: unknown[] = [];
  for (const target of targets) {
    try {
      killGroup(target.pgid);
    } catch (err: unknown) {
      errors.push(
        new Error(`kill ${target.label} failed: ${errorMessage(err)}; workspace kept at ${ws.root}`, { cause: err }),
      );
    }
  }
  const waitResults = await Promise.allSettled(
    targets.map(async (target) => waitForGroupEmpty(target, DISPOSE_GROUP_WAIT_MS, ws.root)),
  );
  for (const result of waitResults) {
    if (result.status === "rejected") errors.push(result.reason);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(
      errors,
      `failed to dispose ${String(errors.length)} process group(s); workspace kept at ${ws.root}`,
    );
  }
  // 放在抛错之后：组停不空时输出管道可能一直不关，先等它就报不出是哪一组。
  await Promise.allSettled(ws.suites.map(async (suite) => suite.exited));
  if (isAbsolute(ws.root) && basename(ws.root).startsWith(WORK_PREFIX)) {
    await rm(ws.root, { recursive: true, force: true });
  }
}
