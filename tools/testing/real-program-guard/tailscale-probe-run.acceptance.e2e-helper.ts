import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { writeExecutableScript } from "../fixtures/executable-script.ts";
import { removeReadOnlyTree } from "../fixtures/writable-tree-cleanup.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const WORK_PREFIX = "orca-real-program-";
const SHORT_PREFIX = "orp-";
const CHILD_TIMEOUT_MS = 18_000;
const TOOL_NAMES = ["sh", "env", "git", "ps", "uname", "cat"] as const;
const ISOLATED_DIRS = {
  HOME: "home", XDG_CONFIG_HOME: "config", XDG_DATA_HOME: "data", XDG_STATE_HOME: "state",
  XDG_CACHE_HOME: "cache", XDG_RUNTIME_DIR: "runtime", TMPDIR: "tmp",
} as const;

export type ProbeFiles = Readonly<Record<string, string>>;

interface ProbeTestResult {
  readonly status: string;
  readonly failure: string;
}

export interface ProbeRunResult {
  readonly code: number | null;
  readonly output: string;
  readonly realCalls: readonly string[];
  readonly realPathBin: string;
  readonly realAppBin: string;
  readonly testOf: (title: string) => ProbeTestResult;
}

export interface ProbeRun {
  readonly result: Promise<ProbeRunResult>;
  readonly dispose: () => Promise<void>;
}

const JsonReportSchema = z.object({
  testResults: z.array(z.object({
    assertionResults: z.array(z.object({
      title: z.string(), status: z.string(), failureMessages: z.array(z.string()).nullish(),
    })),
  })),
});

function childConfigSource(root: string): string {
  return `import { isAbsolute, resolve } from "node:path";
import repoConfig from ${JSON.stringify(join(REPO_ROOT, "vitest.config.ts"))};
const root = ${JSON.stringify(root)};
const anchor = (test) => {
  const next = { ...test };
  for (const key of ["setupFiles", "globalSetup"]) {
    if (next[key] === undefined) continue;
    next[key] = [next[key]].flat().map((file) => (isAbsolute(file) ? file : resolve(${JSON.stringify(REPO_ROOT)}, file)));
  }
  return next;
};
const projects = repoConfig.test.projects.map((project) => ({ ...project, test: anchor(project.test) }));
export default {
  ...repoConfig, root, cacheDir: resolve(root, ".vite-cache"),
  test: { ...anchor(repoConfig.test), dir: root, projects, coverage: { enabled: false } },
};
`;
}

const PROBE_KIT_BODY = `import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect } from "vitest";
import { startServer } from ${JSON.stringify(join(REPO_ROOT, "apps/server/src/index.ts"))};
import { EmptyHerdrClient } from ${JSON.stringify(join(REPO_ROOT, "apps/server/src/testing/http-app-tailscale-test-fixture.ts"))};
import { startFakeHerdrServer } from ${JSON.stringify(join(REPO_ROOT, "apps/server/src/testing/fake-herdr-server.ts"))};

export const NOT_INSTALLED = { status: "unavailable", reason: "not_installed" };
const undo = [];
afterEach(async () => { while (undo.length > 0) await undo.pop()(); });

function writeScript(file, lines) {
  writeFileSync(file, ["#!/bin/sh", ...lines, ""].join("\\n"));
  chmodSync(file, 0o755);
  return file;
}

/** 一个用例的独立目录和环境；故意不带 PATH，由各用例自己写。 */
export async function isolated(name, configToml = "") {
  const dir = join(kit.casesDir, name);
  const at = (sub) => { const path = join(dir, sub); mkdirSync(path, { recursive: true }); return path; };
  writeFileSync(join(at("orca-home/config"), "config.toml"), configToml);
  const core = await startFakeHerdrServer();
  undo.push(() => core.close());
  const hc = writeScript(join(dir, "hc"), ['exec "' + process.execPath + '" "' + core.hcBin + '" "$@"']);
  return {
    dir, emptyDir: at("empty-path"),
    env: {
      HOME: at("home"), ORCA_HOME: join(dir, "orca-home"), ORCA_PORT: "0", ORCA_LANG: "en", ORCA_HC_BIN: hc,
      HC_SESSION: "orca-probe-" + name, XDG_CONFIG_HOME: at("config"), XDG_DATA_HOME: at("data"), XDG_STATE_HOME: at("state"),
      XDG_RUNTIME_DIR: at("runtime"),
    },
  };
}

/** 测试自己给的假 tailscale：记一行，再报「在跑」。 */
export function writeOwnFake(dir) {
  mkdirSync(dir, { recursive: true });
  const calls = join(dir, "calls.log");
  writeFileSync(calls, "");
  const status = JSON.stringify({
    BackendState: "Running", MagicDNSSuffix: "tailnet.example", CurrentTailnet: { MagicDNSEnabled: true },
    CertDomains: ["m1.tailnet.example"], Self: { DNSName: "m1.tailnet.example." },
  });
  const bin = writeScript(join(dir, "tailscale"), [
    "printf '%s\\\\n' \\"$*\\" >> '" + calls + "'",
    "case \\"$1\\" in status) printf '%s\\\\n' '" + status + "' ;; *) printf '{}\\\\n' ;; esac",
  ]);
  return { bin, dir, calls };
}

/** 后台 /health 的 tailscaleHost，等到不再是 pending。 */
export async function settledTailscale(baseUrl) {
  let host;
  await expect.poll(async () => {
    host = (await (await fetch(baseUrl + "/health")).json()).tailscaleHost;
    return host?.status ?? "pending";
  }, { timeout: 12_000, message: baseUrl + "/health tailscaleHost.status" }).not.toBe("pending");
  return host;
}

/** 在测试进程里直接起后台。 */
export async function startInProcess(env, extra = {}) {
  const server = await startServer({ boardDistDir: "", configOptions: { env }, ...extra });
  undo.push(() => server.stop());
  return server.baseUrl;
}

/** 照公用夹具写死环境的样子起后台：环境里只有 ORCA_HOME 和 ORCA_PORT，herdr-core 用注入的空客户端。 */
export function startWithFixtureEnv(orcaHome) {
  return startInProcess({ ORCA_HOME: orcaHome, ORCA_PORT: "0" }, {
    configOptions: { env: { ORCA_HOME: orcaHome, ORCA_PORT: "0" }, homeDir: orcaHome }, herdrClient: new EmptyHerdrClient(),
  });
}

function collect(args, env, onText) {
  const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let all = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; all += chunk; onText?.(all); });
  child.stderr.on("data", (chunk) => { all += chunk; });
  const closed = new Promise((done, fail) => {
    child.once("error", fail);
    child.once("close", (code) => { done({ code, stdout, all }); });
  });
  return { child, closed };
}

/** 起一个会留在前台的后台子进程（后台入口或 orca serve），等它报出地址。 */
export async function startAsChild(args, env) {
  let found;
  const listening = new Promise((done) => { found = done; });
  const { child, closed } = collect(args, env, (text) => {
    const match = /listening on (http:\\/\\/127\\.0\\.0\\.1:\\d+)\\//u.exec(text);
    if (match !== null) found(match[1]);
  });
  undo.push(async () => { child.kill("SIGTERM"); await closed.catch(() => undefined); });
  return Promise.race([listening, closed.then(({ code, all }) => { throw new Error("backend exited " + code + ": " + all); })]);
}

/** 跑一条会自己结束的 node 命令，回它打出的 JSON。 */
export async function runForJson(args, env) {
  const { code, stdout, all } = await collect(args, env).closed;
  if (stdout.trim() === "") throw new Error("no JSON on stdout, exit code " + code + ": " + all);
  return JSON.parse(stdout);
}

/** orca tailscale check 的 checks。端口只写进报告里，不会去连；它不收 0，所以不用环境里的 ORCA_PORT。 */
export async function checkTailscale({ ORCA_PORT: _unused, ...env }) {
  return (await runForJson([kit.orcaBin, "tailscale", "check", "--port", "49222"], env)).checks;
}
`;

function probeKitSource(kit: Readonly<Record<string, string>>): string {
  return `export const kit = ${JSON.stringify(kit)};\n${PROBE_KIT_BODY}`;
}

export function probe(...body: readonly string[]): string {
  return [
    'import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";',
    'import { existsSync, readFileSync, realpathSync } from "node:fs";',
    'import { delimiter, join } from "node:path";',
    'import { expect, it } from "vitest";',
    'import { NOT_INSTALLED, checkTailscale, isolated, kit, runForJson, settledTailscale, startAsChild, startInProcess, startWithFixtureEnv, writeOwnFake } from "../probe-kit.mjs";',
    ...body, "",
  ].join("\n");
}

function findOnPath(name: string): string | undefined {
  return (process.env["PATH"] ?? "").split(delimiter).filter((dir) => dir !== "").map((dir) => join(dir, name)).find((file) => existsSync(file));
}

async function writeToolDir(dir: string): Promise<void> {
  await mkdir(dir);
  await symlink(process.execPath, join(dir, "node"));
  for (const name of TOOL_NAMES) {
    const found = findOnPath(name);
    if (found !== undefined) await symlink(found, join(dir, name));
  }
  for (const name of ["systemctl", "launchctl", "loginctl"]) await writeExecutableScript(join(dir, name), "#!/bin/sh\nexit 1\n");
}

async function writeRecorder(dir: string, callsFile: string): Promise<string> {
  await mkdir(dir);
  const bin = join(dir, "tailscale");
  await writeExecutableScript(bin, `#!/bin/sh\nprintf '%s\\tORCA_HOME=%s\\targs=%s\\n' "$0" "$ORCA_HOME" "$*" >> '${callsFile}'\nexit 1\n`);
  return bin;
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (err: unknown) {
    if (!(err instanceof Error && "code" in err && err.code === "ESRCH")) throw err;
  }
}

function runChildVitest(root: string, env: Readonly<Record<string, string>>): Promise<{ readonly code: number | null; readonly output: string }> {
  const args = [
    join(REPO_ROOT, "node_modules", "vitest", "vitest.mjs"), "run", "--config", join(root, "vitest.config.mjs"), "--root", root,
    "--reporter=default", "--reporter=json", `--outputFile.json=${join(root, "report.json")}`,
  ];
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, args, { cwd: root, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const deadline = AbortSignal.timeout(CHILD_TIMEOUT_MS);
    deadline.addEventListener("abort", () => { killGroup(child.pid); });
    let output = "";
    const push = (chunk: Buffer): void => { output += chunk.toString("utf8"); };
    child.stdout.on("data", push);
    child.stderr.on("data", push);
    child.once("error", fail);
    child.once("exit", () => { killGroup(child.pid); });
    child.once("close", (code) => {
      if (code === null && deadline.aborted) {
        fail(new Error(`子 vitest 超时：${String(CHILD_TIMEOUT_MS / 1000)} 秒没跑完，被掐断了，不是探针判出来的结论。到那时的输出：\n${output}`));
      } else done({ code, output });
    });
  });
}

function readReport(root: string, output: string): (title: string) => ProbeTestResult {
  const file = join(root, "report.json");
  const report = existsSync(file) ? parseJson(readFileSync(file, "utf8"), JsonReportSchema) : { testResults: [] };
  const tests = report.testResults.flatMap((entry) => entry.assertionResults);
  return (title) => {
    const found = tests.find((test) => test.title === title);
    return found === undefined
      ? { status: "没跑到", failure: output }
      : { status: found.status, failure: (found.failureMessages ?? []).join("\n") };
  };
}

async function execute(root: string, shortBase: string, files: ProbeFiles): Promise<ProbeRunResult> {
  const at = (...parts: readonly string[]): string => join(root, ...parts);
  for (const dir of ["tools", "cases", "board-dist", ...Object.values(ISOLATED_DIRS)]) await mkdir(at(dir), { mode: 0o700 });
  await writeToolDir(at("bin"));
  const callsFile = at("real-calls.log");
  await writeFile(callsFile, "", "utf8");
  const realPathBin = await writeRecorder(at("real-path"), callsFile);
  const realAppBin = await writeRecorder(at("real-app"), callsFile);
  await writeFile(at("board-dist", "index.html"), "<!doctype html><title>probe</title>\n", "utf8");
  await writeFile(at("vitest.config.mjs"), childConfigSource(root), "utf8");
  await writeFile(at("probe-kit.mjs"), probeKitSource({
    casesDir: at("cases"), realPathBin, realPathDir: at("real-path"), realAppBin, toolDir: at("bin"),
    serverEntry: join(REPO_ROOT, "apps/server/src/index.ts"), orcaBin: join(REPO_ROOT, "apps/cli/src/bin.ts"),
  }), "utf8");
  for (const [name, source] of Object.entries(files)) await writeFile(at("tools", name), source, "utf8");
  const { code, output } = await runChildVitest(root, {
    ...Object.fromEntries(Object.entries(ISOLATED_DIRS).map(([key, dir]) => [key, at(dir)])),
    PATH: [at("real-path"), at("bin")].join(delimiter),
    ORCA_TAILSCALE_APP_BIN: realAppBin,
    ORCA_TEST_PREBUILT_BOARD_DIST: at("board-dist"),
    ORCA_SHORT_SOCKET_BASE_DIR: shortBase,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${at("runtime", "no-such-bus")}`,
    NO_COLOR: "1",
  });
  const realCalls = readFileSync(callsFile, "utf8").split("\n").filter((line) => line !== "");
  return { code, output, realCalls, realPathBin, realAppBin, testOf: readReport(root, output) };
}

export function startProbeRun(files: ProbeFiles): ProbeRun {
  const dirs: Array<readonly [dir: string, prefix: string]> = [];
  const makeDir = async (base: string, prefix: string): Promise<string> => {
    const dir = realpathSync(await mkdtemp(join(base, prefix)));
    dirs.push([dir, prefix]);
    return dir;
  };
  const result = (async (): Promise<ProbeRunResult> => {
    const root = await makeDir(tmpdir(), WORK_PREFIX);
    return execute(root, await makeDir(process.env["ORCA_SHORT_SOCKET_DIR"] ?? "/tmp", SHORT_PREFIX), files);
  })();
  return {
    result,
    dispose: async () => {
      await Promise.allSettled([result]);
      for (const [dir, prefix] of dirs) await removeReadOnlyTree(dir, prefix);
    },
  };
}
