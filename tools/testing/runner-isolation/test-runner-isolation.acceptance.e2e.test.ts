import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseJson } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const VITEST_CLI = join(REPO, "node_modules", "vitest", "vitest.mjs");
const MARKER = "ORCA_ISOLATED_RUN";
const DIR_KEYS = ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"] as const;
const OUTSIDE_KEYS = ["ORCA_HOME", "ORCA_DATA_DIR", "ORCA_STATE_DIR", "ORCA_LOG_DIR", "ORCA_PORT", "ORCA_URL"] as const;
const SHARED_ROOTS = new Set(["/", "/tmp", "/var/tmp", "/private/tmp"]);
const WORK_PREFIX = "orca-216-runner-";
const PROBE_TOKEN = "runner-isolation-probe";
const CHILD_TIMEOUT_MS = 15_000;
const PROBE_FILES = {
  unitA: `tools/${PROBE_TOKEN}-a.test.ts`,
  unitB: `tools/${PROBE_TOKEN}-b.test.ts`,
  integration: `tools/${PROBE_TOKEN}-c.integration.test.ts`,
  e2e: `tools/${PROBE_TOKEN}-d.e2e.test.ts`,
} as const;
type ProbeName = keyof typeof PROBE_FILES;


const SeenEnvSchema = z.object({
  dirs: z.record(z.string(), z.object({ value: z.string(), real: z.string() }).nullable()),
  outside: z.record(z.string(), z.string().nullable()),
  marker: z.string().nullable(),
});
type SeenEnv = z.infer<typeof SeenEnvSchema>;
type Reports = Readonly<Record<string, SeenEnv>>;

function realOf(path: string): string {
  let current = resolve(path);
  const tail: string[] = [];
  while (!existsSync(current) && dirname(current) !== current) {
    tail.unshift(basename(current));
    current = dirname(current);
  }
  return join(realpathSync(current), ...tail);
}

function isSameOrInside(candidate: string, ancestor: string): boolean {
  return candidate === ancestor || candidate.startsWith(ancestor.endsWith(sep) ? ancestor : `${ancestor}${sep}`);
}

function commonRoot(paths: readonly string[]): string {
  const split = paths.map((p) => p.split(sep));
  const first = split[0] ?? [];
  let n = 0;
  while (n < first.length && split.every((parts) => parts[n] === first[n])) n += 1;
  const joined = first.slice(0, n).join(sep);
  return joined === "" ? sep : joined;
}

function seenInThisProcess(): SeenEnv {
  return {
    dirs: Object.fromEntries(DIR_KEYS.map((key) => {
      const value = process.env[key];
      return [key, value === undefined || value === "" ? null : { value, real: realOf(value) }];
    })),
    outside: Object.fromEntries(OUTSIDE_KEYS.map((key) => [key, process.env[key] ?? null])),
    marker: process.env[MARKER] ?? null,
  };
}

function fileRoot(seen: SeenEnv): string {
  return commonRoot(DIR_KEYS.map((key) => seen.dirs[key]?.real ?? sep));
}

function isolationProblems(seen: SeenEnv): string[] {
  const problems: string[] = [];
  const accountHome = realOf(userInfo().homedir);
  for (const key of DIR_KEYS) {
    const dir = seen.dirs[key] ?? null;
    if (dir === null || !isAbsolute(dir.value)) problems.push(`${key} 没指到绝对路径：${String(dir?.value)}`);
    else if (isSameOrInside(dir.real, accountHome)) problems.push(`${key}=${dir.value} 在系统账号家目录下`);
  }
  const root = fileRoot(seen);
  if (SHARED_ROOTS.has(root) || isSameOrInside(accountHome, root)) {
    problems.push(`HOME 和四个 XDG 目录不在同一个本文件自己的目录下（共同上级只到 ${root}）`);
  }
  for (const key of OUTSIDE_KEYS) {
    const value = seen.outside[key] ?? null;
    if (value !== null && value !== "") problems.push(`${key} 没清掉：${value}`);
  }
  if (seen.marker === null || seen.marker.trim() === "") problems.push(`${MARKER} 没设`);
  return problems;
}

function sharedDirProblems(reports: Reports): string[] {
  const roots = Object.entries(reports).map(([name, seen]) => [name, fileRoot(seen)] as const);
  return roots.flatMap(([a, rootA], i) => roots.slice(i + 1)
    .filter(([, rootB]) => isSameOrInside(rootA, rootB) || isSameOrInside(rootB, rootA))
    .map(([b, rootB]) => `${a} 和 ${b} 的目录没分开：${rootA} / ${rootB}`));
}

it("#216 1 e2e 项目：HOME 和四个 XDG 目录在本文件自己的临时目录、不在系统账号家目录下，ORCA_* 已清掉，标记已设", () => {
  expect(isolationProblems(seenInThisProcess())).toEqual([]);
});


function childConfigSource(root: string): string {
  return [
    'import { isAbsolute, resolve } from "node:path";',
    `import loaded from ${JSON.stringify(join(REPO, "vitest.config.ts"))};`,
    `const REPO = ${JSON.stringify(REPO)};`,
    `const ROOT = ${JSON.stringify(root)};`,
    'const base = typeof loaded === "function" ? await loaded({ command: "serve", mode: "test" }) : loaded;',
    "const toAbs = (v) => (Array.isArray(v) ? v : [v]).map((p) => (typeof p === 'string' && !isAbsolute(p) ? resolve(REPO, p) : p));",
    "const fix = (t) => t === undefined ? t : { ...t, ...(t.globalSetup === undefined ? {} : { globalSetup: toAbs(t.globalSetup) }),",
    "  ...(t.setupFiles === undefined ? {} : { setupFiles: toAbs(t.setupFiles) }) };",
    "const projects = (base.test?.projects ?? []).map((p) => (typeof p === 'object' && p !== null ? { ...p, test: fix(p.test) } : p));",
    "export default { ...base, root: ROOT, cacheDir: resolve(ROOT, '.vite-cache'),",
    "  test: { ...fix(base.test), dir: ROOT, projects, coverage: { enabled: false } } };",
    "",
  ].join("\n");
}

function probeSource(reportFile: string): string {
  return [
    'import { existsSync, realpathSync, writeFileSync } from "node:fs";',
    'import { basename, dirname, join, resolve } from "node:path";',
    'import { it } from "vitest";',
    "const realOf = (p) => { let cur = resolve(p); const tail = [];",
    "  while (!existsSync(cur) && dirname(cur) !== cur) { tail.unshift(basename(cur)); cur = dirname(cur); }",
    "  return join(realpathSync(cur), ...tail); };",
    `const DIR_KEYS = ${JSON.stringify(DIR_KEYS)};`,
    `const OUTSIDE_KEYS = ${JSON.stringify(OUTSIDE_KEYS)};`,
    'it("reports what this file sees", () => {',
    "  const dirs = Object.fromEntries(DIR_KEYS.map((k) => { const v = process.env[k];",
    "    return [k, v === undefined || v === '' ? null : { value: v, real: realOf(v) }]; }));",
    "  const outside = Object.fromEntries(OUTSIDE_KEYS.map((k) => [k, process.env[k] ?? null]));",
    `  writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify({ dirs, outside, marker: process.env[${JSON.stringify(MARKER)}] ?? null }));`,
    "});",
    "",
  ].join("\n");
}

function fakeManagerSource(log: string, reachable: boolean): string {
  const answer = reachable
    ? "case \"$*\" in *show-environment*) printf 'HOME=/nonexistent\\nPATH=/usr/bin:/bin\\n' ;; *is-system-running*) echo running ;; esac\nexit 0"
    : "echo 'Failed to connect to bus: No such file or directory' >&2\nexit 1";
  return `#!/bin/sh\nprintf '%s %s\\n' "$(basename "$0")" "$*" >> '${log}'\n${answer}\n`;
}

interface Workspace {
  readonly root: string;
  readonly config: string;
  readonly reports: string;
  readonly env: Readonly<Record<string, string>>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function createWorkspace(managerReachable: boolean): Promise<Workspace> {
  const root = await mkdtemp(join(tmpdir(), WORK_PREFIX));
  cleanups.push(async () => {
    if (basename(root).startsWith(WORK_PREFIX) && isAbsolute(root)) await rm(root, { recursive: true, force: true });
  });
  const d = (...parts: string[]): string => join(root, ...parts);
  for (const dir of ["tools", "reports", "home", "xdg/config", "xdg/data", "xdg/state", "xdg/cache", "run", "fakebin"]) {
    await mkdir(d(dir), { recursive: true, mode: 0o700 });
  }
  for (const name of ["systemctl", "launchctl", "loginctl"]) {
    await writeFile(d("fakebin", name), fakeManagerSource(d("managers.log"), managerReachable), { mode: 0o755 });
    await chmod(d("fakebin", name), 0o755);
  }
  for (const [name, file] of Object.entries(PROBE_FILES)) await writeFile(d(file), probeSource(d("reports", `${name}.json`)), "utf8");
  await writeFile(d("vitest.config.mjs"), childConfigSource(root), "utf8");
  const env: Record<string, string> = {
    PATH: `${d("fakebin")}:${process.env["PATH"] ?? "/usr/bin:/bin"}`,
    HOME: d("home"),
    XDG_CONFIG_HOME: d("xdg/config"),
    XDG_DATA_HOME: d("xdg/data"),
    XDG_STATE_HOME: d("xdg/state"),
    XDG_CACHE_HOME: d("xdg/cache"),
    XDG_RUNTIME_DIR: d("run"),
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${d("run", "no-such-bus")}`,
    HC_SESSION: `orca-216-${basename(root)}`,
    TMPDIR: tmpdir(),
    NO_COLOR: "1",
  };
  return { root, config: d("vitest.config.mjs"), reports: d("reports"), env };
}

function outsideValues(ws: Workspace): Record<string, string> {
  return {
    ORCA_HOME: join(ws.root, "outside", "home"),
    ORCA_DATA_DIR: join(ws.root, "outside", "data"),
    ORCA_STATE_DIR: join(ws.root, "outside", "state"),
    ORCA_LOG_DIR: join(ws.root, "outside", "logs"),
    ORCA_PORT: "1",
    ORCA_URL: "http://127.0.0.1:1/",
  };
}

interface ChildRun {
  readonly code: number | null;
  readonly timedOut: boolean;
  readonly output: string;
}

function runChildVitest(ws: Workspace, args: readonly string[], extraEnv: Readonly<Record<string, string>>): Promise<ChildRun> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [VITEST_CLI, "run", "--config", ws.config, "--root", ws.root, ...args, PROBE_TOKEN], {
      cwd: ws.root,
      env: { ...ws.env, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: CHILD_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    let output = "";
    child.stdout.on("data", (c: Buffer) => { output += c.toString("utf8"); });
    child.stderr.on("data", (c: Buffer) => { output += c.toString("utf8"); });
    child.once("error", fail);
    child.once("close", (code, signal) => { done({ code, timedOut: signal === "SIGKILL", output }); });
  });
}

async function readReports(ws: Workspace): Promise<Reports> {
  const reports: Record<string, SeenEnv> = {};
  for (const file of (await readdir(ws.reports)).sort()) {
    const name = file.replace(/\.json$/u, "");
    if (Object.hasOwn(PROBE_FILES, name)) reports[name] = parseJson(await readFile(join(ws.reports, file), "utf8"), SeenEnvSchema);
  }
  return reports;
}

function problemsByFile(reports: Reports): Record<string, string[]> {
  return Object.fromEntries(Object.entries(reports).map(([name, seen]) => [name, isolationProblems(seen)]));
}

const PROJECT_RUNS: ReadonlyArray<{ readonly project: string; readonly files: readonly ProbeName[] }> = [
  { project: "unit", files: ["unitA", "unitB"] },
  { project: "integration", files: ["integration"] },
  { project: "e2e", files: ["e2e"] },
];

describe("#216 1 子 vitest：外面设上 ORCA_*，每个测试文件都隔离好、目录互不相同", () => {
  it("#216 1 直接 vitest run（不经 pnpm 脚本）、三个 project 一起跑", async () => {
    const ws = await createWorkspace(false);
    const run = await runChildVitest(ws, [], outsideValues(ws));
    expect({ code: run.code, timedOut: run.timedOut }, run.output).toEqual({ code: 0, timedOut: false });
    const reports = await readReports(ws);
    expect(Object.keys(reports).sort()).toEqual(Object.keys(PROBE_FILES).sort());
    expect(problemsByFile(reports)).toEqual({ unitA: [], unitB: [], integration: [], e2e: [] });
    expect(sharedDirProblems(reports)).toEqual([]);
  });

  it.each(PROJECT_RUNS)("#216 1 只跑 $project 一个 project（--project $project）也一样", async ({ project, files }) => {
    const ws = await createWorkspace(false);
    const run = await runChildVitest(ws, ["--project", project], outsideValues(ws));
    expect({ code: run.code, timedOut: run.timedOut }, run.output).toEqual({ code: 0, timedOut: false });
    const reports = await readReports(ws);
    expect(Object.keys(reports).sort()).toEqual([...files].sort());
    expect(problemsByFile(reports)).toEqual(Object.fromEntries(files.map((name) => [name, []])));
    expect(sharedDirProblems(reports)).toEqual([]);
  });
});

it("#216 3 开跑即查：systemctl --user 连得上服务管理器时，整次运行退出码非 0、一个测试都不跑、报错写明", async () => {
  const ws = await createWorkspace(true);
  const run = await runChildVitest(ws, [], {});
  const ran = Object.keys(await readReports(ws));
  expect({ exitedNonZero: run.code !== 0 && run.code !== null, timedOut: run.timedOut, testsRan: ran }, run.output).toEqual({
    exitedNonZero: true,
    timedOut: false,
    testsRan: [],
  });
  expect(run.output).toMatch(/systemctl|service manager|服务管理器/iu);
});
