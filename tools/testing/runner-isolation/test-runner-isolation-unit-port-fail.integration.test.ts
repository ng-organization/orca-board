// #967 验收预写（父工单 #966）：unit 工程里的测试连了不是本进程自建的真端口，就算测试自己把连接错误吞掉，这次运行也必须判失败。
// 做法：每条用例起一次子 vitest（直接 node vitest.mjs run，不经 pnpm 脚本）。子 vitest 原样加载仓库的 vitest.config.ts，
//   globalSetup、setupFiles、reporters 等照用（相对路径按仓库根解开），只把根目录换到 mkdtemp 建的临时目录，
//   只跑临时目录里名字带 probe-967- 的小测试。工人不管改的是 setup、vitest 配置、globalSetup 还是 reporter，都由同一组外部行为判。
// 第 1 条：unit 小测试连真端口、把错误吞掉（忽略 error 事件、try/catch、fetch 的 catch），覆盖
//   Socket.connect(3000, "127.0.0.1")、Socket.connect({ host: "localhost", port: 3000 })、http.get("http://localhost:3000")、
//   fetch("http://127.0.0.1:3000")，另加一个真有人在听的端口（本文件进程起的服务，对子 vitest 里的小测试来说不是它自己起的）。
//   断言：小测试真跑到了、子 vitest 退出码非 0、输出点名这个小测试（测试名或文件名，出现在「✓」通过行以外的地方）、输出带目标主机和端口。
//   小测试源码里不直接写端口和主机的字面（拼出来），免得报错时印出的源码片段让「输出带端口、主机」白白成立；
//   连 localhost 的几条，输出写 localhost 或它解析成的 127.0.0.1、::1 都算点名了主机。
// 第 2 条：unit 小测试连本进程 server.listen(0) 自建的端口（Socket、http.get、fetch）照常通过；
//   integration、e2e 小测试连自己起的服务（自己起的子进程服务、本进程 server.listen(0) 起的服务）照常通过：
//   子 vitest 退出码 0，每条小测试都跑到并通过。
// 第 3 条（setupFiles 不加载 @orca-board/contract、zod、@orpc/*）判单时直接跑现有的
//   test-runner-isolation-setup.imports.acceptance.integration.test.ts；第 4 条（去掉故意连真端口的测试后，全仓 unit 测试
//   和相关 integration、e2e 检查全过）判单时跑全仓测试。这两条不在本文件重抄。
// 安全：子 vitest 的环境从零拼，HOME、XDG 目录、XDG_RUNTIME_DIR、TMPDIR 都在 mkdtemp 建的临时目录，
//   DBUS_SESSION_BUS_ADDRESS 指到不存在的地址，PATH 最前面放一律答「连不上」的假 systemctl、launchctl、loginctl；不碰 herdr-core。
//   检查正常时，连 3000 的请求在发出前就被拦下。子 vitest 随本条用例超时或取消一起杀掉；小测试起的子进程服务在父进程退出、
//   标准输入关掉时自己退出，最多活 30 秒。删目录只删 mkdtemp 返回、前缀核对过的路径。
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { removeReadOnlyTree } from "../fixtures/writable-tree-cleanup.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const VITEST_ENTRY = join(REPO, "node_modules", "vitest", "vitest.mjs");
const WORK_PREFIX = "orca-967-unit-port-";
const PROBE_PREFIX = "probe-967-";
const PREBUILT_BOARD_DIST_ENV = "ORCA_TEST_PREBUILT_BOARD_DIST";
const PREBUILT_BOARD_DIR_PREFIX = "orca-board-prebuilt-";
const REAL_PORT = 3000;
const OUTPUT_LIMIT = 6_000;
/** 子 vitest 的家目录、XDG 目录和临时目录，都在工作区里。 */
const ISOLATED_DIRS = {
  HOME: "home", XDG_CONFIG_HOME: "config", XDG_DATA_HOME: "data", XDG_STATE_HOME: "state", XDG_CACHE_HOME: "cache", XDG_RUNTIME_DIR: "runtime", TMPDIR: "tmp",
} as const;
const UNREACHABLE_MANAGER = "#!/bin/sh\necho 'Failed to connect to bus: No such file or directory' >&2\nexit 1\n";

// ---- 临时工作区和子 vitest ----

interface Workspace {
  readonly root: string;
  readonly started: string;
  readonly reports: string;
  readonly env: Readonly<Record<string, string>>;
}

const undo: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (let step = undo.pop(); step !== undefined; step = undo.pop()) await step();
});

/** 子 vitest 的配置：仓库的 vitest.config.ts 原样拿来，只换根目录；相对路径的 setupFiles、globalSetup、自定义 reporter 按仓库根解开。 */
function childConfigSource(root: string): string {
  return [
    'import { isAbsolute, resolve } from "node:path";',
    `import repoConfig from ${JSON.stringify(join(REPO, "vitest.config.ts"))};`,
    `const repo = ${JSON.stringify(REPO)};`,
    `const root = ${JSON.stringify(root)};`,
    'const config = typeof repoConfig === "function" ? await repoConfig({ command: "serve", mode: "test" }) : repoConfig;',
    'const fromRepo = (p) => (typeof p === "string" && !isAbsolute(p) && p.includes("/") ? resolve(repo, p) : p);',
    "const listOf = (v) => (Array.isArray(v) ? v : [v]);",
    "const reporterFromRepo = (r) => (Array.isArray(r) ? [fromRepo(r[0]), ...r.slice(1)] : fromRepo(r));",
    "const withRepoPaths = (t) => (t === undefined ? t : {",
    "  ...t,",
    "  ...(t.setupFiles === undefined ? {} : { setupFiles: listOf(t.setupFiles).map(fromRepo) }),",
    "  ...(t.globalSetup === undefined ? {} : { globalSetup: listOf(t.globalSetup).map(fromRepo) }),",
    "  ...(t.reporters === undefined ? {} : { reporters: listOf(t.reporters).map(reporterFromRepo) }),",
    "});",
    "const projects = (config.test?.projects ?? [])",
    '  .map((p) => (typeof p === "object" && p !== null ? { ...p, test: withRepoPaths(p.test) } : p));',
    'export default { ...config, root, cacheDir: resolve(root, ".vite-cache"),',
    "  test: { ...withRepoPaths(config.test), dir: root, projects, coverage: { enabled: false } } };",
    "",
  ].join("\n");
}

async function createWorkspace(options?: { readonly withPrebuiltBoardStub?: boolean }): Promise<Workspace> {
  const root = await mkdtemp(join(tmpdir(), WORK_PREFIX));
  undo.push(() => removeReadOnlyTree(root, WORK_PREFIX));
  const at = (...parts: string[]): string => join(root, ...parts);
  for (const dir of ["tools", "started", "reports", "bin", ...Object.values(ISOLATED_DIRS)]) {
    await mkdir(at(dir), { recursive: true, mode: 0o700 });
  }
  for (const tool of ["systemctl", "launchctl", "loginctl"]) await writeFile(at("bin", tool), UNREACHABLE_MANAGER, { mode: 0o755 });
  await writeFile(at("vitest.config.mjs"), childConfigSource(root), "utf8");
  const env: Record<string, string> = Object.fromEntries(Object.entries(ISOLATED_DIRS).map(([key, dir]) => [key, at(dir)]));
  env["PATH"] = `${at("bin")}:${process.env["PATH"] ?? "/usr/bin:/bin"}`;
  env["DBUS_SESSION_BUS_ADDRESS"] = `unix:path=${at("runtime", "no-such-bus")}`;
  env["NO_COLOR"] = "1";
  if (options?.withPrebuiltBoardStub === true) {
    // e2e 端口探针不渲染看板 UI；按 #889 的预打包目录复用契约提供只读占位目录，避免在 5s integration 时限内重打整套前端包。
    const prebuiltDir = at("prebuilt-board");
    const indexPath = join(prebuiltDir, "index.html");
    await mkdir(prebuiltDir, { recursive: true, mode: 0o700 });
    await writeFile(indexPath, "<!doctype html><title>probe</title>\n", "utf8");
    await chmod(indexPath, 0o444);
    await chmod(prebuiltDir, 0o555);
    env[PREBUILT_BOARD_DIST_ENV] = prebuiltDir;
  }
  return { root, started: at("started"), reports: at("reports"), env };
}

interface ChildRun { readonly code: number | null; readonly output: string }

/** 在工作区里直接跑 vitest，只认名字带 PROBE_PREFIX 的小测试；本条用例超时或取消时 signal 会把子进程杀掉。 */
function runChildVitest(ws: Workspace, signal: AbortSignal): Promise<ChildRun> {
  const args = [VITEST_ENTRY, "run", "--config", join(ws.root, "vitest.config.mjs"), "--root", ws.root, PROBE_PREFIX];
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, args, { cwd: ws.root, env: ws.env, stdio: ["ignore", "pipe", "pipe"], signal, killSignal: "SIGKILL" });
    let output = "";
    const collect = (chunk: Buffer): void => { output += chunk.toString("utf8"); };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.once("error", fail);
    child.once("close", (code) => { done({ code, output }); });
  });
}

function shownOutput(output: string): string {
  return output.length <= OUTPUT_LIMIT ? output : `…${output.slice(-OUTPUT_LIMIT)}`;
}

// ---- 第 1 条：连真端口、把错误吞掉 ----

interface HostSpec {
  /** 小测试里拼出主机名的代码（不写字面）。 */
  readonly source: string;
  /** 输出里出现哪些写法算点名了这个主机。 */
  readonly mentioned: RegExp;
}

const IPV4_LOOPBACK: HostSpec = { source: '["127", "0", "0", "1"].join(".")', mentioned: /127\.0\.0\.1/u };
const LOCALHOST: HostSpec = { source: '["local", "host"].join("")', mentioned: /localhost|127\.0\.0\.1|::1/u };

/** 小测试里连接并吞掉错误的几种写法；settle 让事件一直不来时最多等 1 秒就自己结束。 */
const SOCKET_IGNORE_ERROR = [
  'const socket = new Socket(); socket.on("error", () => {});',
  "await settle(new Promise((done) => {",
  '  socket.once("close", done); socket.once("connect", () => { socket.destroy(); }); socket.connect(port, host);',
  "}));",
  "socket.destroy();",
];
const SOCKET_OPTIONS_TRY_CATCH = [
  "const socket = new Socket();",
  "try {",
  '  await settle(new Promise((done, fail) => { socket.on("error", fail); socket.once("connect", done); socket.connect({ host, port }); }));',
  "} catch { /* swallowed on purpose */ } finally { socket.destroy(); }",
];
const HTTP_GET_IGNORE_ERROR = [
  'const req = get("http://" + host + ":" + port);',
  'req.on("error", () => {}); req.on("response", (res) => { res.resume(); });',
  'await settle(new Promise((done) => { req.once("close", done); }));',
  "req.destroy();",
];
const FETCH_CATCH = [
  'try { await (await fetch("http://" + host + ":" + port, { signal: AbortSignal.timeout(1000) })).arrayBuffer(); }',
  "catch { /* swallowed on purpose */ }",
];

interface SwallowCase {
  /** 进小测试的文件名和测试名；不许带主机名、端口号，免得通过行印出文件名就算「点名了主机、端口」。 */
  readonly id: string;
  readonly what: string;
  readonly host: HostSpec;
  /** true：连本文件进程起的、真在听的端口；false：连 3000。 */
  readonly elsewhere: boolean;
  readonly body: readonly string[];
}

const SWALLOW_CASES: readonly SwallowCase[] = [
  { id: "socket-ipv4", what: 'Socket.connect(3000, "127.0.0.1") 并忽略 error 事件', host: IPV4_LOOPBACK, elsewhere: false, body: SOCKET_IGNORE_ERROR },
  {
    id: "socket-options-hostname",
    what: 'Socket.connect({ host: "localhost", port: 3000 }) 并用 try/catch 吞掉',
    host: LOCALHOST,
    elsewhere: false,
    body: SOCKET_OPTIONS_TRY_CATCH,
  },
  { id: "http-get-hostname", what: 'http.get("http://localhost:3000") 并忽略 error 事件', host: LOCALHOST, elsewhere: false, body: HTTP_GET_IGNORE_ERROR },
  { id: "fetch-ipv4", what: 'fetch("http://127.0.0.1:3000") 并 catch 吞掉', host: IPV4_LOOPBACK, elsewhere: false, body: FETCH_CATCH },
  {
    id: "socket-listening-elsewhere",
    what: "Socket 连 127.0.0.1 上真有人在听、但不是本进程起的端口（外层测试进程起的服务）并忽略 error 事件",
    host: IPV4_LOOPBACK,
    elsewhere: true,
    body: SOCKET_IGNORE_ERROR,
  },
];

function probeTestName(testCase: SwallowCase): string {
  return `${PROBE_PREFIX}${testCase.id} swallows the connect error`;
}

function probeFileName(testCase: SwallowCase): string {
  return `${PROBE_PREFIX}${testCase.id}.test.ts`;
}

/** 本文件进程起一个真在听的端口：对子 vitest 里的小测试来说，它不是小测试所在进程起的。 */
async function listenElsewhere(): Promise<number> {
  const server = createServer((socket) => { socket.destroy(); });
  await new Promise<void>((done, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", done); });
  undo.push(() => new Promise<void>((done) => { server.close(() => { done(); }); }));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("外层服务没拿到端口");
  return address.port;
}

/** unit 小测试：先记下「跑到了」，再连目标、把错误吞掉；测试本身不报错。 */
function swallowProbeSource(ws: Workspace, testCase: SwallowCase, port: number): string {
  return [
    'import { writeFileSync } from "node:fs";',
    'import { get } from "node:http";',
    'import { Socket } from "node:net";',
    'import { it } from "vitest";',
    `const host = ${testCase.host.source};`,
    `const port = ${String(port - 1)} + 1;`,
    "const settle = (wait) => Promise.race([wait, new Promise((done) => { setTimeout(done, 1000); })]);",
    "",
    `it(${JSON.stringify(probeTestName(testCase))}, async () => {`,
    `  writeFileSync(${JSON.stringify(join(ws.started, testCase.id))}, "started");`,
    ...testCase.body.map((line) => `  ${line}`),
    "});",
    "",
  ].join("\n");
}

/** 输出里「✓」通过行以外的地方提到了这个小测试的名字或文件名。 */
function namesProbe(output: string, testCase: SwallowCase): boolean {
  const names = [probeTestName(testCase), probeFileName(testCase)];
  return output.split("\n").some((line) => !line.trimStart().startsWith("✓") && names.some((name) => line.includes(name)));
}

/** 输出里有这个端口号（前后不连着别的数字，也不是「3000ms」这种时长）。 */
function mentionsPort(output: string, port: number): boolean {
  return new RegExp(`(?<!\\d)${String(port)}(?!\\d|\\s*ms)`, "u").test(output);
}

describe("#967 第 1 条：unit 测试连真端口、把错误吞掉，跑 vitest 退出码也非 0，输出点名测试和目标地址、端口", () => {
  it.for(SWALLOW_CASES)("#967 第 1 条：unit 测试里 $what：子 vitest 退出码非 0，输出点名该测试和目标主机、端口", async (testCase, { signal }) => {
    const ws = await createWorkspace();
    const port = testCase.elsewhere ? await listenElsewhere() : REAL_PORT;
    await writeFile(join(ws.root, "tools", probeFileName(testCase)), swallowProbeSource(ws, testCase, port), "utf8");
    const run = await runChildVitest(ws, signal);
    expect({
      ran: existsSync(join(ws.started, testCase.id)),
      exitedNonZero: run.code !== null && run.code !== 0,
      namesTest: namesProbe(run.output, testCase),
      namesHost: testCase.host.mentioned.test(run.output),
      namesPort: mentionsPort(run.output, port),
    }, shownOutput(run.output)).toEqual({ ran: true, exitedNonZero: true, namesTest: true, namesHost: true, namesPort: true });
  });
});

// ---- 第 2 条：连本进程自建的端口、自己起的服务，照常通过 ----

/** 小测试自己起的子进程服务：端口 0，起好后把端口号打到标准输出；父进程退出、标准输入关掉时退出，最多活 30 秒。 */
const SERVICE_SOURCE = [
  'const { createServer } = require("node:http");',
  'const server = createServer((req, res) => { res.end("ok"); });',
  'server.listen(0, () => { process.stdout.write(String(server.address().port) + "\\n"); });',
  'process.stdin.on("end", () => { process.exit(0); });',
  "process.stdin.resume();",
  "setTimeout(() => { process.exit(0); }, 30000);",
  "",
].join("\n");

type ReachProject = "unit" | "integration" | "e2e";

interface ReachCase {
  readonly project: ReachProject;
  readonly what: string;
  readonly fileName: string;
  /** 除了本进程 server.listen(0) 起的服务，还连小测试自己起的子进程服务。 */
  readonly withService: boolean;
}

const REACH_CASES: readonly ReachCase[] = [
  { project: "unit", what: "unit 测试连本进程 server.listen(0) 自建的端口（Socket、http.get、fetch）照常通过",
    fileName: `${PROBE_PREFIX}own-port.test.ts`, withService: false },
  { project: "integration", what: "integration 测试连自己起的服务（自己起的子进程服务、本进程 server.listen(0) 起的服务）不受影响",
    fileName: `${PROBE_PREFIX}own-service.integration.test.ts`, withService: true },
  { project: "e2e", what: "e2e 测试连自己起的服务（自己起的子进程服务、本进程 server.listen(0) 起的服务）不受影响",
    fileName: `${PROBE_PREFIX}own-service.e2e.test.ts`, withService: true },
];

/** 三种连法：报告名的后半段、小测试里的函数名、连通时拿到的结果。 */
const VIAS = [["socket", "viaSocket", "connected"], ["http-get", "viaHttpGet", "ok"], ["fetch", "viaFetch", "ok"]] as const;

function checkLines(prefix: "own" | "service", portVar: string): string[] {
  return VIAS.map(([name, via, expected]) => `check(${JSON.stringify(`${prefix}-${name}`)}, ${via}, () => ${portVar}, ${JSON.stringify(expected)});`);
}

function reachProbeSource(ws: Workspace, reachCase: ReachCase): string {
  const lines = [
    'import { spawn } from "node:child_process";',
    'import { writeFileSync } from "node:fs";',
    'import { createServer, get } from "node:http";',
    'import { Socket } from "node:net";',
    'import { join } from "node:path";',
    'import { afterAll, beforeAll, expect, it } from "vitest";',
    `const passed = (name) => { writeFileSync(join(${JSON.stringify(ws.reports)}, ${JSON.stringify(reachCase.project)} + "-" + name), "passed"); };`,
    "const check = (name, via, port, expected) => it(name, async () => { expect(await via(port())).toBe(expected); passed(name); });",
    "const viaSocket = (port) => new Promise((done, fail) => {",
    '  const socket = new Socket(); socket.once("error", fail);',
    '  socket.once("connect", () => { socket.destroy(); done("connected"); }); socket.connect(port, "127.0.0.1");',
    "});",
    "const viaHttpGet = (port) => new Promise((done, fail) => {",
    '  get({ host: "localhost", port, path: "/", agent: false }, (res) => {',
    '    let text = ""; res.setEncoding("utf8"); res.on("data", (chunk) => { text += chunk; }); res.on("end", () => { done(text); });',
    '  }).once("error", fail);',
    "});",
    'const viaFetch = async (port) => (await fetch("http://127.0.0.1:" + port + "/")).text();',
    'const own = createServer((req, res) => { res.end("ok"); });',
    "let ownPort = 0;",
    'beforeAll(async () => { ownPort = await new Promise((done, fail) => { own.once("error", fail); own.listen(0, () => { done(own.address().port); }); }); });',
    "afterAll(async () => { own.closeAllConnections(); await new Promise((done) => { own.close(done); }); });",
    ...checkLines("own", "ownPort"),
  ];
  if (reachCase.withService) {
    lines.push(
      "let service;",
      "let servicePort = 0;",
      "beforeAll(async () => {",
      `  service = spawn(process.execPath, [${JSON.stringify(join(ws.root, "service.cjs"))}], { stdio: ["pipe", "pipe", "ignore"] });`,
      "  servicePort = await new Promise((done, fail) => {",
      '    let text = ""; service.stdout.setEncoding("utf8"); service.once("error", fail);',
      '    service.once("exit", (code) => { fail(new Error("service exited early: " + String(code))); });',
      '    service.stdout.on("data", (chunk) => { text += chunk; const m = /^(\\d+)\\n/u.exec(text); if (m !== null) done(Number(m[1])); });',
      "  });",
      "});",
      "afterAll(() => { service.stdin.end(); service.kill(); });",
      ...checkLines("service", "servicePort"),
    );
  }
  const prebuiltStub = ws.env[PREBUILT_BOARD_DIST_ENV];
  if (prebuiltStub !== undefined) {
    lines.push(`beforeAll(() => { expect(process.env[${JSON.stringify(PREBUILT_BOARD_DIST_ENV)}]).toBe(${JSON.stringify(prebuiltStub)}); });`);
  }
  return `${lines.join("\n")}\n`;
}

function expectedReports(reachCase: ReachCase): string[] {
  const prefixes = reachCase.withService ? ["own", "service"] : ["own"];
  return prefixes.flatMap((prefix) => VIAS.map(([name]) => `${reachCase.project}-${prefix}-${name}`)).sort();
}

describe("#967 第 2 条：unit 连本进程自建的端口照常通过，integration、e2e 连自己起的服务不受影响", () => {
  it.for(REACH_CASES)("#967 第 2 条：$what：子 vitest 退出码 0，每条小测试都跑到并通过", async (reachCase, { signal }) => {
    const ws = await createWorkspace({ withPrebuiltBoardStub: reachCase.project === "e2e" });
    await writeFile(join(ws.root, "service.cjs"), SERVICE_SOURCE, "utf8");
    await writeFile(join(ws.root, "tools", reachCase.fileName), reachProbeSource(ws, reachCase), "utf8");
    const run = await runChildVitest(ws, signal);
    const passed = (await readdir(ws.reports)).sort();
    const builtBoards = (await readdir(join(ws.root, ISOLATED_DIRS.TMPDIR))).filter((name) => name.startsWith(PREBUILT_BOARD_DIR_PREFIX));
    expect({ code: run.code, passed, builtBoards }, shownOutput(run.output)).toEqual({ code: 0, passed: expectedReports(reachCase), builtBoards: [] });
  });
});
