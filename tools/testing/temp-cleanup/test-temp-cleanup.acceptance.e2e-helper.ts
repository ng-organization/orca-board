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
const PROBE_TOKEN = "p1101";
const CHILD_TIMEOUT_MS = 18_000;
const HELD_TIMEOUT_MS = 120_000;
const RUN_DIR_PREFIX = "orca-test-run-";
const DROPPED_KEYS = new Set(["TMPDIR", "TMP", "TEMP", "NODE_COMPILE_CACHE"]);

export interface Sandbox {
  readonly work: string;
  readonly sys: string;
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
    if (isPerm(err)) return true;
    throw err;
  }
}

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

export function probe(...body: readonly string[]): string {
  const header = [
    'import { execFileSync } from "node:child_process";', 'import * as fs from "node:fs";', 'import { createServer } from "node:net";',
    'import { tmpdir } from "node:os";', 'import { join } from "node:path";', 'import { it } from "vitest";',
  ];
  return `${[...header, ...body].join("\n")}\n`;
}

export async function writeChildRoot(sb: Sandbox, name: string, probes: Readonly<Record<string, string>>): Promise<string> {
  const root = join(sb.work, `root-${name}`);
  await mkdir(join(root, "tools"), { recursive: true });
  await writeFile(join(root, "vitest.config.mjs"), configSource(root), "utf8");
  for (const [file, source] of Object.entries(probes)) await writeFile(join(root, "tools", `${PROBE_TOKEN}-${file}.test.ts`), source, "utf8");
  return root;
}

function childEnv(sb: Sandbox, root: string, extra: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const kept = Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST") && !key.startsWith("ORCA_") && !DROPPED_KEYS.has(key));
  return {
    ...Object.fromEntries(kept), TMPDIR: sb.sys, TMP: sb.sys, TEMP: sb.sys, ORCA_SHORT_SOCKET_BASE_DIR: sb.shortBase,
    XDG_STATE_HOME: join(root, "xdg-state"), NO_COLOR: "1", ...extra,
  };
}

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

export async function orcaEntries(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((name) => name.startsWith("orca-")).sort();
}

function realOf(path: string): string {
  let current = resolve(path);
  const rest: string[] = [];
  while (!existsSync(current) && dirname(current) !== current) {
    rest.unshift(basename(current));
    current = dirname(current);
  }
  return join(realpathSync(current), ...rest);
}

export function topChildOf(base: string, candidate: string | null): string | null {
  if (candidate === null || !realOf(candidate).startsWith(`${base}${sep}`)) return null;
  const first = realOf(candidate).slice(base.length + 1).split(sep)[0] ?? "";
  return first === "" ? null : join(base, first);
}

export function runDirIn(sys: string, ...candidates: ReadonlyArray<string | null>): string | null {
  const tops = candidates.map((candidate) => topChildOf(sys, candidate));
  return tops.find((top) => top !== null && basename(top).startsWith(RUN_DIR_PREFIX)) ?? null;
}

export function isInside(candidate: string | null, ancestor: string): boolean {
  return candidate !== null && (realOf(candidate) === ancestor || realOf(candidate).startsWith(`${ancestor}${sep}`));
}

export async function backdateTree(path: string, ageMs: number): Promise<void> {
  const when = new Date(Date.now() - ageMs);
  if ((await lstat(path)).isDirectory()) {
    for (const name of await readdir(path)) await backdateTree(join(path, name), ageMs);
  }
  await lutimes(path, when, when);
}


const HELD_TAG = "P1101-HELD";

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

export async function backdateRun(held: Held, ageMs: number): Promise<void> {
  for (const dir of [held.runDir, held.shortDir]) {
    if (dir !== null) await backdateTree(dir, ageMs);
  }
}


export interface Leftovers {
  readonly dirs: readonly string[];
  readonly files: readonly string[];
}

const STRANGER = [
  "const fs = require('node:fs'); const { dirs, files } = JSON.parse(process.argv[1]);",
  "for (const dir of dirs) fs.mkdirSync(dir); for (const file of files) fs.writeFileSync(file, 'x');",
  "process.stdout.write(String(process.pid));",
].join(" ");

export async function strangerLeaves(left: Leftovers): Promise<number> {
  const { stdout } = await promisify(execFile)(process.execPath, ["-e", STRANGER, JSON.stringify(left)]);
  return Number(stdout);
}

export function once<T>(make: () => Promise<T>): () => Promise<T> {
  let made: Promise<T> | null = null;
  return () => (made ??= make());
}
