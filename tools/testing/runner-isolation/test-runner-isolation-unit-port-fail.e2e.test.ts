import { existsSync } from "node:fs";
import { readdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ISOLATED_DIRS,
  PREBUILT_BOARD_DIST_ENV,
  createIsolatedVitestWorkspace,
  runIsolatedVitest,
  type IsolatedVitestWorkspace,
} from "./isolated-vitest.integration-helper.ts";

const WORK_PREFIX = "orca-967-unit-port-";
const PROBE_PREFIX = "probe-967-";
const PREBUILT_BOARD_DIR_PREFIX = "orca-board-prebuilt-";
const REAL_PORT = 3000;
const OUTPUT_LIMIT = 6_000;


type Workspace = IsolatedVitestWorkspace;

const undo: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (let step = undo.pop(); step !== undefined; step = undo.pop()) await step();
});

async function createWorkspace(options?: { readonly withPrebuiltBoardStub?: boolean }): Promise<Workspace> {
  const ws = await createIsolatedVitestWorkspace(WORK_PREFIX, options);
  undo.push(ws.remove);
  return ws;
}

function shownOutput(output: string): string {
  return output.length <= OUTPUT_LIMIT ? output : `…${output.slice(-OUTPUT_LIMIT)}`;
}


interface HostSpec {
  readonly source: string;
  readonly mentioned: RegExp;
}

const IPV4_LOOPBACK: HostSpec = { source: '["127", "0", "0", "1"].join(".")', mentioned: /127\.0\.0\.1/u };
const LOCALHOST: HostSpec = { source: '["local", "host"].join("")', mentioned: /localhost|127\.0\.0\.1|::1/u };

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
  readonly id: string;
  readonly what: string;
  readonly host: HostSpec;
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

async function listenElsewhere(): Promise<number> {
  const server = createServer((socket) => { socket.destroy(); });
  await new Promise<void>((done, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", done); });
  undo.push(() => new Promise<void>((done) => { server.close(() => { done(); }); }));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("外层服务没拿到端口");
  return address.port;
}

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

function namesProbe(output: string, testCase: SwallowCase): boolean {
  const names = [probeTestName(testCase), probeFileName(testCase)];
  return output.split("\n").some((line) => !line.trimStart().startsWith("✓") && names.some((name) => line.includes(name)));
}

function mentionsPort(output: string, port: number): boolean {
  return new RegExp(`(?<!\\d)${String(port)}(?!\\d|\\s*ms)`, "u").test(output);
}

describe("#967 第 1 条：unit 测试连真端口、把错误吞掉，跑 vitest 退出码也非 0，输出点名测试和目标地址、端口", () => {
  it.for(SWALLOW_CASES)("#967 第 1 条：unit 测试里 $what：子 vitest 退出码非 0，输出点名该测试和目标主机、端口", async (testCase, { signal }) => {
    const ws = await createWorkspace();
    const port = testCase.elsewhere ? await listenElsewhere() : REAL_PORT;
    await writeFile(join(ws.root, "tools", probeFileName(testCase)), swallowProbeSource(ws, testCase, port), "utf8");
    const run = await runIsolatedVitest(ws, [PROBE_PREFIX], signal);
    expect({
      ran: existsSync(join(ws.started, testCase.id)),
      exitedNonZero: run.code !== null && run.code !== 0,
      namesTest: namesProbe(run.output, testCase),
      namesHost: testCase.host.mentioned.test(run.output),
      namesPort: mentionsPort(run.output, port),
    }, shownOutput(run.output)).toEqual({ ran: true, exitedNonZero: true, namesTest: true, namesHost: true, namesPort: true });
  });
});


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
    const run = await runIsolatedVitest(ws, [PROBE_PREFIX], signal);
    const passed = (await readdir(ws.reports)).sort();
    const builtBoards = (await readdir(join(ws.root, ISOLATED_DIRS.TMPDIR))).filter((name) => name.startsWith(PREBUILT_BOARD_DIR_PREFIX));
    expect({ code: run.code, passed, builtBoards }, shownOutput(run.output)).toEqual({ code: 0, passed: expectedReports(reachCase), builtBoards: [] });
  });
});
