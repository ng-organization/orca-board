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
export const DEFAULT_CONFIG_FILE = join(REPO_ROOT, "tools", "testing", "test-concurrency", "test-concurrency.toml");
export const CONFIG_FILE_NAME = "test-concurrency.toml";
const WORK_PREFIX = "orca-1067-cap-";
const PROBE_PREFIX = "probe-1067-";
const PROBE_HOLD_LIMIT_MS = 18_000;
const UNREACHABLE_MANAGER = "#!/bin/sh\necho 'Failed to connect to bus: No such file or directory' >&2\nexit 1\n";
const SANDBOX_DIRS = {
  HOME: "home", XDG_CONFIG_HOME: "xdg/config", XDG_DATA_HOME: "xdg/data", XDG_STATE_HOME: "xdg/state",
  XDG_CACHE_HOME: "xdg/cache", XDG_RUNTIME_DIR: "run", TMPDIR: "tmp", ORCA_HOME: "orca-home",
} as const;
const REAL_CI_VARS = {
  CI: "true", GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "99999", GITHUB_RUN_ATTEMPT: "1", GITHUB_WORKFLOW: "ci",
} as const;

const NESTED_LIMIT_MS = 60_000;

export type ProbeHold = { readonly kind: "release" } | { readonly kind: "barrier"; readonly count: number } | { readonly kind: "none" };

export interface Workspace {
  readonly root: string;
  readonly signals: string;
  readonly localEnv: Readonly<Record<string, string>>;
  readonly ciEnv: Readonly<Record<string, string>>;
  readonly overrideFile: string;
  readonly scrub: (text: string) => string;
  readonly suites: Suite[];
  readonly inners: Workspace[];
}

export interface Suite {
  readonly name: string;
  readonly pid: number;
  readonly exited: Promise<number | null>;
  readonly exitCode: () => number | null | undefined;
  readonly output: () => string;
}

export interface StartOptions {
  readonly onlyIndex?: number;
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

export function readLeaseSlots(ws: Workspace): readonly number[] {
  const file = join(resolveRuntimePaths({ env: ws.localEnv }).stateDir, "test-concurrency", "leases.toml");
  if (!existsSync(file)) return [];
  const { leases } = LedgerSchema.parse(parseToml(readFileSync(file, "utf8")));
  return leases.map((lease) => lease.slots).sort((left, right) => left - right);
}

export function readRunLimits(ws: Workspace, suite: string): readonly number[] {
  const file = join(ws.signals, "runs", `${suite}.json`);
  return existsSync(file) ? parseJson(readFileSync(file, "utf8"), RunLimitsSchema).maxWorkers : [];
}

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
  await Promise.allSettled(ws.suites.map(async (suite) => suite.exited));
  if (isAbsolute(ws.root) && basename(ws.root).startsWith(WORK_PREFIX)) {
    await rm(ws.root, { recursive: true, force: true });
  }
}
