import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { isPidAlive } from "./temp-cleanup-fs.ts";
import {
  REPO, Scope, isGroupAlive, isInside, killGroup, lit, probe, tail, writeChildRoot, type ChildResult, type RunningChild, type Sandbox,
} from "./test-temp-cleanup.acceptance.e2e-helper.ts";

const PROJECTS = ["unit", "integration", "e2e"] as const;
type Project = (typeof PROJECTS)[number];
const PROBE_FILES: Readonly<Record<Project, string>> = { unit: "claude-dir", integration: "claude-dir.integration", e2e: "claude-dir.e2e" };
const PROBE_FILTER = "claude-dir";
const CHILD_TIMEOUT_MS = 18_000;


type SentinelKey =
  | "CLAUDE_CONFIG_DIR"
  | "XDG_DATA_HOME"
  | "XDG_CACHE_HOME"
  | "AGY_SWAP_HOME"
  | "AGY_SWAP_GEMINI_DIR";

interface Outside {
  readonly root: string;
  readonly sentinels: Readonly<Record<SentinelKey, string>>;
  readonly stateHome: string;
  readonly env: Readonly<Record<string, string>>;
}

async function createOutside(sb: Sandbox): Promise<Outside> {
  const root = join(sb.work, "outside");
  const at = (name: string): string => join(root, name);
  const prebuiltBoard = at("prebuilt-board");
  for (const dir of [
    at("home"), at("config"), at("state"), at("cache"), at("run"), prebuiltBoard,
    join(at("claude"), "projects", "fake"),
    join(at("data"), "agy-swap", "sessions", "1", "antigravity-cli"),
    join(at("agy-swap-home"), "sessions", "1", "antigravity-cli"),
    join(at("agy-swap-gemini"), "antigravity-cli"),
  ]) await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(at("claude"), "projects", "fake", "sentinel.jsonl"), '{"fake":"sentinel"}\n', "utf8");
  await writeFile(join(prebuiltBoard, "index.html"), "<!doctype html><title>probe</title>\n", "utf8");
  const sentinels: Readonly<Record<SentinelKey, string>> = {
    CLAUDE_CONFIG_DIR: at("claude"),
    XDG_DATA_HOME: at("data"),
    XDG_CACHE_HOME: at("cache"),
    AGY_SWAP_HOME: at("agy-swap-home"),
    AGY_SWAP_GEMINI_DIR: at("agy-swap-gemini"),
  };
  const env = {
    ...sentinels, XDG_STATE_HOME: at("state"), XDG_CONFIG_HOME: at("config"), HOME: at("home"),
    XDG_RUNTIME_DIR: at("run"), DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(at("run"), "no-such-bus")}`,
    PATH: process.env["PATH"] ?? "/usr/bin:/bin", TMPDIR: sb.sys, TMP: sb.sys, TEMP: sb.sys,
    ORCA_SHORT_SOCKET_BASE_DIR: sb.shortBase, ORCA_TEST_COMPILE_CACHE_DIR: sb.cacheDir, ORCA_TEST_PREBUILT_BOARD_DIST: prebuiltBoard,
    NO_COLOR: "1",
  };
  return { root, sentinels, stateHome: at("state"), env };
}


function lookSource(outside: Outside): string {
  return [
    `const sentinels = ${lit(Object.values(outside.sentinels))};`,
    "const look = (env) => ({ claude: env.CLAUDE_CONFIG_DIR ?? null,",
    "  leaks: Object.entries(env).filter(([, v]) => sentinels.includes(v)).map(([k, v]) => k + '=' + v).sort() });",
  ].join("\n");
}

function probeSource(outside: Outside, report: string): string {
  const subprocess = `${lookSource(outside)}\nprocess.stdout.write(JSON.stringify(look(process.env)));`;
  return probe(
    'import { afterAll, beforeAll, describe } from "vitest";',
    `import { resolveDefaultOwnerQuoteRoots } from ${lit(join(REPO, "packages/leak-scan/src/index.ts"))};`,
    lookSource(outside),
    `const args = ["-e", ${lit(subprocess)}];`,
    "const lookEverywhere = () => ({",
    "  self: look(process.env),",
    '  childWithoutEnv: JSON.parse(execFileSync(process.execPath, args, { encoding: "utf8" })),',
    '  childWithCopiedEnv: JSON.parse(execFileSync(process.execPath, args, { encoding: "utf8", env: { ...process.env } })),',
    "  roots: resolveDefaultOwnerQuoteRoots(),",
    "});",
    `const stateFiles = () => fs.readdirSync(${lit(outside.stateHome)}, { recursive: true, withFileTypes: true })`,
    '  .filter((entry) => entry.isFile()).map((entry) => fs.readFileSync(join(entry.parentPath, entry.name), "utf8"));',
    "const seen = {};",
    'it("claude-dir: what a test sees when it sets nothing", () => {',
    "  seen.untouched = lookEverywhere(); seen.stateHome = process.env.XDG_STATE_HOME ?? null; seen.outsideStateFiles = stateFiles();",
    "});",
    'describe("claude-dir: the test sets its own", () => {',
    "  beforeAll(() => { seen.ownDir = fs.mkdtempSync(join(tmpdir(), 'own-claude-')); process.env.CLAUDE_CONFIG_DIR = seen.ownDir; });",
    "  afterAll(() => { delete process.env.CLAUDE_CONFIG_DIR; });",
    '  it("claude-dir: sees its own value", () => {',
    `    seen.own = lookEverywhere(); fs.writeFileSync(${lit(report)}, JSON.stringify(seen));`,
    "  });",
    "});",
  );
}

function recordOutsideSource(outside: Outside, report: string): string {
  return [
    'import { writeFileSync as recordOutside } from "node:fs";',
    `recordOutside(${lit(report)}, JSON.stringify(Object.fromEntries(${lit(Object.keys(outside.sentinels))}.map((k) => [k, process.env[k] ?? null]))));`,
    "",
  ].join("\n");
}


const LookSchema = z.object({ claude: z.string().nullable(), leaks: z.array(z.string()) });
const EverywhereSchema = z.object({ self: LookSchema, childWithoutEnv: LookSchema, childWithCopiedEnv: LookSchema, roots: z.array(z.string()) });
const ReportSchema = z.object({
  untouched: EverywhereSchema, own: EverywhereSchema, ownDir: z.string(), stateHome: z.string().nullable(), outsideStateFiles: z.array(z.string()),
});
type Report = z.infer<typeof ReportSchema>;
const OutsideSeenSchema = z.record(z.string(), z.string().nullable());

interface Scene {
  readonly sb: Sandbox;
  readonly outside: Outside;
  readonly pid: number;
  readonly reports: Readonly<Record<Project, Report>>;
}

function scrub(sb: Sandbox, text: string): string {
  return text.replaceAll(sb.work, "<沙盒>").replaceAll(sb.shortBase, "<短目录>").replaceAll(REPO, "<仓库>").replaceAll(userInfo().homedir, "~");
}

function startChildVitest(scope: Scope, root: string, env: Readonly<Record<string, string>>): RunningChild {
  const args = [join(REPO, "node_modules", "vitest", "vitest.mjs"), "run", "--config", join(root, "vitest.config.mjs"), "--root", root, PROBE_FILTER];
  const child = spawn(process.execPath, args, {
    cwd: root, env, detached: true, stdio: ["ignore", "pipe", "pipe"], timeout: CHILD_TIMEOUT_MS, killSignal: "SIGKILL",
  });
  let output = "";
  const collect = (chunk: Buffer): void => { output += chunk.toString("utf8"); };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  const closed = new Promise<ChildResult>((done, fail) => {
    child.once("error", fail);
    child.once("close", (code, signal) => { done({ code, signal, output }); });
  });
  const run = scope.track({ child, closed, line: () => Promise.reject(new Error("这里的小测试不往输出里报标记")) });
  child.once("exit", () => { if (child.signalCode !== null) killGroup(run); });
  return run;
}

async function playScene(scope: Scope): Promise<Scene> {
  const sb = await scope.createSandbox();
  const outside = await createOutside(sb);
  const reportOf = (name: string): string => join(sb.reports, `${name}.json`);
  const root = await writeChildRoot(sb, "claude-dir", Object.fromEntries(PROJECTS.map((p) => [PROBE_FILES[p], probeSource(outside, reportOf(p))])));
  await appendFile(join(root, "vitest.config.mjs"), recordOutsideSource(outside, reportOf("outside")), "utf8");

  const run = startChildVitest(scope, root, outside.env);
  const result = await run.closed;
  const missing = ["outside", ...PROJECTS].filter((name) => !existsSync(reportOf(name)));
  if (result.code !== 0 || missing.length > 0 || run.child.pid === undefined) {
    const why = `退出码 ${String(result.code)}，信号 ${String(result.signal)}，没写出的报告：${missing.length > 0 ? missing.join("、") : "无"}`;
    throw new Error(`子 vitest 没好好跑完（${why}）：\n${scrub(sb, tail(result.output))}`);
  }
  const outsideSeen = parseJson(await readFile(reportOf("outside"), "utf8"), OutsideSeenSchema);
  const notPassed = Object.entries(outside.sentinels).filter(([key, value]) => outsideSeen[key] !== value).map(([key]) => key);
  if (notPassed.length > 0) throw new Error(`哨兵值没传到子 vitest，测了也不算数：${notPassed.join("、")}`);

  const read = async (project: Project): Promise<Report> => parseJson(await readFile(reportOf(project), "utf8"), ReportSchema);
  return { sb, outside, pid: run.child.pid, reports: { unit: await read("unit"), integration: await read("integration"), e2e: await read("e2e") } };
}


describe("#1363 外面设的 CLAUDE_CONFIG_DIR 不漏进 unit、integration、e2e 测试", () => {
  const scope = new Scope();
  let played: Promise<Scene> | null = null;
  const sceneOnce = (): Promise<Scene> => (played ??= playScene(scope));
  afterAll(() => scope.dispose());

  const inEach = <T>(scene: Scene, judge: (report: Report) => T): Record<Project, T> => ({
    unit: judge(scene.reports.unit), integration: judge(scene.reports.integration), e2e: judge(scene.reports.e2e),
  });
  const everywhere = <T>(value: T): Record<Project, T> => ({ unit: value, integration: value, e2e: value });
  const shown = (scene: Scene, values: readonly string[]): string[] => values.map((value) => scrub(scene.sb, value));
  const leaksOf = (scene: Scene, leaks: readonly string[], keys: ReadonlyArray<keyof Outside["sentinels"]>): string[] =>
    shown(scene, leaks.filter((leak) => keys.some((key) => leak.endsWith(`=${scene.outside.sentinels[key]}`))));

  it("#1363 标准 1：三类测试进程里都看不到外面 CLAUDE_CONFIG_DIR 的哨兵值", async () => {
    const scene = await sceneOnce();
    expect(inEach(scene, (r) => leaksOf(scene, r.untouched.self.leaks, ["CLAUDE_CONFIG_DIR"]))).toEqual(everywhere([]));
  });

  it("#1363 标准 1（护栏）：三类测试进程里都看不到外面 XDG_DATA_HOME、XDG_CACHE_HOME 的哨兵值", async () => {
    const scene = await sceneOnce();
    expect(inEach(scene, (r) => leaksOf(scene, r.untouched.self.leaks, ["XDG_DATA_HOME", "XDG_CACHE_HOME"]))).toEqual(everywhere([]));
  });

  it("找对话目录改严：三类测试进程里都看不到外面 AGY_SWAP_HOME、AGY_SWAP_GEMINI_DIR 的哨兵值", async () => {
    const scene = await sceneOnce();
    expect(inEach(scene, (r) => leaksOf(scene, r.untouched.self.leaks, ["AGY_SWAP_HOME", "AGY_SWAP_GEMINI_DIR"]))).toEqual(everywhere([]));
  });

  it("#1363 标准 2：测试再起的子进程也看不到三个哨兵值，不写 env 的和照抄 process.env 的都算", async () => {
    const scene = await sceneOnce();
    expect(inEach(scene, (r) => ({ withoutEnv: shown(scene, r.untouched.childWithoutEnv.leaks), copiedEnv: shown(scene, r.untouched.childWithCopiedEnv.leaks) })))
      .toEqual(everywhere({ withoutEnv: [], copiedEnv: [] }));
  });

  it("#1363 标准 3：产品自己的函数在测试进程里算出来的对话目录，没有一个在哨兵目录下面", async () => {
    const scene = await sceneOnce();
    expect(inEach(scene, (r) => ({
      computedSome: r.untouched.roots.length > 0, underSentinel: shown(scene, r.untouched.roots.filter((root) => isInside(root, scene.outside.root))),
    }))).toEqual(everywhere({ computedSome: true, underSentinel: [] }));
  });

  it("#1363 标准 4（护栏）：测试自己设的 CLAUDE_CONFIG_DIR 照常有效，自己进程、它起的子进程、产品的找目录函数都看得到", async () => {
    const scene = await sceneOnce();
    expect(inEach(scene, (r) => ({
      self: r.own.self.claude === r.ownDir, withoutEnv: r.own.childWithoutEnv.claude === r.ownDir,
      copiedEnv: r.own.childWithCopiedEnv.claude === r.ownDir, roots: r.own.roots.includes(r.ownDir),
    }))).toEqual(everywhere({ self: true, withoutEnv: true, copiedEnv: true, roots: true }));
  });

  it("#1363 标准 5（护栏）：跑的时候名额账记在外面的 XDG_STATE_HOME 里，测试进程看到的 XDG_STATE_HOME 是本次运行的临时目录", async () => {
    const scene = await sceneOnce();
    const namesThisRun = new RegExp(`^pid = ${String(scene.pid)}$`, "mu");
    expect(inEach(scene, (r) => ({
      ledgerOutside: r.outsideStateFiles.some((text) => namesThisRun.test(text)), stateHomeIsTemporary: isInside(r.stateHome, scene.sb.sys),
    }))).toEqual(everywhere({ ledgerOutside: true, stateHomeIsTemporary: true }));
  });
});


describe("#1894 Scope.dispose 删沙盒前先停净同组晚退进程", () => {
  const strayRuns: RunningChild[] = [];
  const strayDirs: string[] = [];

  afterEach(async () => {
    const errors: unknown[] = [];
    for (const run of strayRuns.splice(0)) {
      try {
        killGroup(run);
        await expect.poll(() => isGroupAlive(run.child.pid ?? 0), { timeout: 3_000, interval: 10 }).toBe(false);
      } catch (err: unknown) {
        errors.push(err);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(errors, `failed to stop ${String(errors.length)} process group(s)`);
    }
    for (const dir of strayDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("主进程退出码 0 后，同组不占 stdout/stderr 的子进程还在往 ccache 写入并改名时，dispose 应先停掉它再删干净沙盒", async () => {
    const scope = new Scope();
    const sb = await scope.createSandbox();
    strayDirs.push(sb.work, sb.shortBase);
    const cacheBucket = join(sb.cacheDir, "v-late-writer");
    const pidFile = join(sb.signals, "grandchild.pid");
    const readyFile = join(sb.signals, "grandchild.ready");

    const grandchildCode = [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      `const dir = ${lit(cacheBucket)};`,
      `fs.mkdirSync(dir, { recursive: true });`,
      `fs.writeFileSync(${lit(pidFile)}, String(process.pid));`,
      "setTimeout(() => { process.exit(0); }, 15_000);",
      "let seq = 0;",
      "const tick = () => {",
      "  try {",
      "    fs.mkdirSync(dir, { recursive: true });",
      '    const tmp = path.join(dir, `entry.tmp.${seq}`);',
      '    const dst = path.join(dir, `entry.${seq}`);',
      '    fs.writeFileSync(tmp, "x");',
      "    fs.renameSync(tmp, dst);",
      "    seq += 1;",
      `    if (seq === 1) fs.writeFileSync(${lit(readyFile)}, "ok");`,
      "  } catch {}",
      "};",
      "tick();",
      "setInterval(tick, 1);",
    ].join("\n");
    const mainCode = [
      'const { spawn } = require("node:child_process");',
      'const fs = require("node:fs");',
      `spawn(process.execPath, ["-e", ${lit(grandchildCode)}], { stdio: "ignore" });`,
      `const timer = setInterval(() => { if (fs.existsSync(${lit(readyFile)})) { clearInterval(timer); process.exit(0); } }, 5);`,
    ].join("\n");

    const child = spawn(process.execPath, ["-e", mainCode], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5_000,
      killSignal: "SIGKILL",
    });
    const closed = new Promise<ChildResult>((done, fail) => {
      child.once("error", fail);
      child.once("close", (code, signal) => { done({ code, signal, output: "" }); });
    });
    strayRuns.push(scope.track({ child, closed, line: () => Promise.reject(new Error("unused")) }));

    expect(await closed).toMatchObject({ code: 0, signal: null });
    const grandchildPid = Number((await readFile(pidFile, "utf8")).trim());
    expect(isPidAlive(grandchildPid), "dispose 前同组晚退子进程应仍在运行").toBe(true);

    await scope.dispose();

    expect(isPidAlive(grandchildPid), "dispose 返回后同组晚退子进程应已退出").toBe(false);
    expect(existsSync(sb.work), "dispose 返回后沙盒目录应已删干净").toBe(false);
    expect(existsSync(sb.shortBase), "dispose 返回后短目录应已删干净").toBe(false);
  });
});
