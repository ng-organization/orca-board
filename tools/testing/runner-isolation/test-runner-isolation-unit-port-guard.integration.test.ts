// #967 审查补测：覆盖延迟连接不卡死收尾、零真实连接 + 错误码断言、afterAll 与多条违规合并。
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const VITEST_BIN = join(REPO_ROOT, "node_modules", "vitest", "vitest.mjs");
const TEMP_PREFIX = "orca-967-guard-gap-";
const CHILD_TIMEOUT_MS = 10_000;
const ENV_SUBDIRS = {
  HOME: "home",
  XDG_CONFIG_HOME: "config",
  XDG_DATA_HOME: "data",
  XDG_STATE_HOME: "state",
  XDG_CACHE_HOME: "cache",
  XDG_RUNTIME_DIR: "runtime",
  TMPDIR: "tmp",
} as const;

interface ChildWorkspace {
  readonly root: string;
  readonly evidenceDir: string;
  readonly env: Readonly<Record<string, string>>;
}

interface ChildOutcome {
  readonly code: number | null;
  readonly output: string;
  readonly elapsedMs: number;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (let fn = cleanups.pop(); fn !== undefined; fn = cleanups.pop()) await fn();
});

function buildChildConfig(root: string): string {
  return [
    'import { isAbsolute, resolve } from "node:path";',
    `import base from ${JSON.stringify(join(REPO_ROOT, "vitest.config.ts"))};`,
    `const repo = ${JSON.stringify(REPO_ROOT)};`,
    `const root = ${JSON.stringify(root)};`,
    'const cfg = typeof base === "function" ? await base({ command: "serve", mode: "test" }) : base;',
    'const fix = (p) => (typeof p === "string" && !isAbsolute(p) && p.includes("/") ? resolve(repo, p) : p);',
    "const arr = (v) => (Array.isArray(v) ? v : [v]);",
    "const patch = (t) => (t === undefined ? t : {",
    "  ...t,",
    "  ...(t.setupFiles === undefined ? {} : { setupFiles: arr(t.setupFiles).map(fix) }),",
    "  ...(t.globalSetup === undefined ? {} : { globalSetup: arr(t.globalSetup).map(fix) }),",
    "});",
    "const projects = (cfg.test?.projects ?? []).map((p) => (typeof p === 'object' && p !== null ? { ...p, test: patch(p.test) } : p));",
    'export default { ...cfg, root, cacheDir: resolve(root, ".vite-cache"), test: { ...patch(cfg.test), dir: root, projects, coverage: { enabled: false } } };',
    "",
  ].join("\n");
}

async function setupWorkspace(): Promise<ChildWorkspace> {
  const root = await mkdtemp(join(tmpdir(), TEMP_PREFIX));
  cleanups.push(async () => {
    if (isAbsolute(root) && basename(root).startsWith(TEMP_PREFIX)) await rm(root, { recursive: true, force: true });
  });
  const at = (...parts: string[]): string => join(root, ...parts);
  for (const name of ["tools", "evidence", "bin", ...Object.values(ENV_SUBDIRS)]) {
    await mkdir(at(name), { recursive: true, mode: 0o700 });
  }
  const fakeMgr = "#!/bin/sh\nexit 1\n";
  for (const bin of ["systemctl", "launchctl", "loginctl"]) await writeFile(at("bin", bin), fakeMgr, { mode: 0o755 });
  await writeFile(at("vitest.config.mjs"), buildChildConfig(root), "utf8");
  const env: Record<string, string> = Object.fromEntries(Object.entries(ENV_SUBDIRS).map(([k, v]) => [k, at(v)]));
  env["PATH"] = `${at("bin")}:${process.env["PATH"] ?? "/usr/bin:/bin"}`;
  env["DBUS_SESSION_BUS_ADDRESS"] = `unix:path=${at("runtime", "no-bus")}`;
  env["NO_COLOR"] = "1";
  return { root, evidenceDir: at("evidence"), env };
}

function runProbe(ws: ChildWorkspace, fileName: string, signal: AbortSignal): Promise<ChildOutcome> {
  const startedAt = Date.now();
  const args = [VITEST_BIN, "run", "--config", join(ws.root, "vitest.config.mjs"), "--root", ws.root, fileName];
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, args, {
      cwd: ws.root,
      env: ws.env,
      stdio: ["ignore", "pipe", "pipe"],
      signal: AbortSignal.any([signal, AbortSignal.timeout(CHILD_TIMEOUT_MS)]),
      killSignal: "SIGKILL",
    });
    let output = "";
    const push = (chunk: Buffer): void => {
      output += chunk.toString("utf8");
    };
    child.stdout.on("data", push);
    child.stderr.on("data", push);
    child.once("error", fail);
    child.once("close", (code) => {
      done({ code, output, elapsedMs: Date.now() - startedAt });
    });
  });
}

async function startCountingServer(): Promise<{ readonly port: number; readonly connections: () => number }> {
  let count = 0;
  const server = createServer((socket) => {
    count += 1;
    socket.destroy();
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", done);
  });
  cleanups.push(() => new Promise<void>((done) => {
    server.close(() => {
      done();
    });
  }));
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("listening server did not report a port");
  return { port: addr.port, connections: () => count };
}

function hostExpr(kind: "ipv4" | "localhost"): string {
  return kind === "ipv4" ? '["127", "0", "0", "1"].join(".")' : '["local", "host"].join("")';
}

/** 只在报错行（排除 ✓ 通过行与汇总行）里同时找到文件名与目标地址端口。 */
function hasViolationLine(output: string, fileName: string, endpointPattern: RegExp): boolean {
  return output.split("\n").some((line) => {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("✓") || /^(?:Test Files|Tests|Start at|Duration|filter:)\b/u.test(trimmed)) return false;
    return trimmed.includes(fileName) && endpointPattern.test(trimmed);
  });
}

async function listLeftoverRunDirs(ws: ChildWorkspace): Promise<string[]> {
  return (await readdir(join(ws.root, "tmp"))).filter((name) => name.startsWith("orca-test-run-"));
}

function delayedProbeSource(scheduler: "setTimeout" | "setImmediate", marker: string): string {
  const triggerBody = scheduler === "setTimeout" ? "setTimeout(attempt, 0);" : "setImmediate(attempt);";
  return [
    'import { writeFileSync } from "node:fs";',
    'import { Socket } from "node:net";',
    'import { it } from "vitest";',
    `const host = ${hostExpr("ipv4")};`,
    "const port = 2999 + 1;",
    'it("delayed-case", () => {',
    "  const attempt = () => {",
    `    writeFileSync(${JSON.stringify(marker)}, "fired");`,
    '    const s = new Socket(); s.on("error", () => {}); s.connect(port, host);',
    "  };",
    `  ${triggerBody}`,
    "});",
    "",
  ].join("\n");
}

function stopHookProbeSource(marker: string): string {
  return [
    'import { writeFileSync } from "node:fs";',
    'import { Socket } from "node:net";',
    'import { it } from "vitest";',
    `const host = ${hostExpr("ipv4")};`,
    "const port = 2999 + 1;",
    "let ran = false;",
    'process.on("message", (msg) => {',
    '  if (ran || typeof msg !== "object" || msg === null || msg.type !== "stop") return;',
    "  ran = true;",
    "  const until = Date.now() + 500;",
    "  while (Date.now() < until) { /* wait past early globalSetup teardown */ }",
    '  const s = new Socket(); s.on("error", () => {}); s.connect(port, host);',
    `  writeFileSync(${JSON.stringify(marker)}, "fired");`,
    "});",
    'it("stop-hook-case", () => {});',
    "",
  ].join("\n");
}

function zeroConnectProbeSource(port: number, reportPath: string): string {
  return [
    'import { writeFileSync } from "node:fs";',
    'import { Socket } from "node:net";',
    'import { it } from "vitest";',
    `const host = ${hostExpr("ipv4")};`,
    `const port = ${String(port - 1)} + 1;`,
    'it("captures-code", async () => {',
    "  const err = await new Promise((done) => {",
    "    const s = new Socket();",
    '    s.once("error", done);',
    '    s.once("connect", () => { s.destroy(); done(null); });',
    "    s.connect(port, host);",
    "  });",
    `  writeFileSync(${JSON.stringify(reportPath)}, String(err?.code ?? "NO_ERROR"));`,
    "});",
    "",
  ].join("\n");
}

it.for(["setTimeout", "setImmediate"] as const)(
  "#967 补测：最后一条测试用 %s 在测试结束后才连真端口并吞错：非 0 退出、报错行点名文件与地址、无残余目录且快速收尾",
  async (scheduler, { signal }) => {
    const ws = await setupWorkspace();
    const fileName = `delayed-${scheduler.toLowerCase()}.test.ts`;
    const marker = join(ws.evidenceDir, scheduler);
    await writeFile(join(ws.root, "tools", fileName), delayedProbeSource(scheduler, marker), "utf8");
    const res = await runProbe(ws, fileName, signal);
    expect({
      fired: existsSync(marker),
      nonZero: res.code !== null && res.code !== 0,
      hasViolation: hasViolationLine(res.output, fileName, /127\.0\.0\.1:3000/u),
      noWorkerHang: !res.output.includes("Failed to terminate forks worker"),
      fastFinish: res.elapsedMs < 8_000,
      leftoverRunDirs: await listLeftoverRunDirs(ws),
    }, res.output).toEqual({
      fired: true,
      nonZero: true,
      hasViolation: true,
      noWorkerHang: true,
      fastFinish: true,
      leftoverRunDirs: [],
    });
  },
);

it("#967 补测：worker 收到 stop 消息忙 500ms 后才连真端口并吞错：必触发、非 0 退出、报错行点名且无残余目录", async ({ signal }) => {
  const ws = await setupWorkspace();
  const fileName = "delayed-on-stop.test.ts";
  const marker = join(ws.evidenceDir, "onStop");
  await writeFile(join(ws.root, "tools", fileName), stopHookProbeSource(marker), "utf8");
  const res = await runProbe(ws, fileName, signal);
  expect({
    fired: existsSync(marker),
    leftoverRunDirs: await listLeftoverRunDirs(ws),
    nonZero: res.code !== null && res.code !== 0,
    hasViolation: hasViolationLine(res.output, fileName, /127\.0\.0\.1:3000/u),
    noWorkerHang: !res.output.includes("Failed to terminate forks worker"),
    fastFinish: res.elapsedMs < 8_000,
  }, res.output).toEqual({
    fired: true,
    leftoverRunDirs: [],
    nonZero: true,
    hasViolation: true,
    noWorkerHang: true,
    fastFinish: true,
  });
});

it("#967 补测：unit 测试连外层真在听的端口：外层收到 0 个连接且错误码为 ERR_ORCA_UNIT_PORT_BLOCKED", async ({ signal }) => {
  const ws = await setupWorkspace();
  const server = await startCountingServer();
  const fileName = "zero-connect-check.test.ts";
  const reportPath = join(ws.evidenceDir, "err-code.txt");
  await writeFile(join(ws.root, "tools", fileName), zeroConnectProbeSource(server.port, reportPath), "utf8");
  const res = await runProbe(ws, fileName, signal);
  const seenCode = existsSync(reportPath) ? await readFile(reportPath, "utf8") : "MISSING";
  expect({
    nonZero: res.code !== null && res.code !== 0,
    errorCode: seenCode,
    serverConnections: server.connections(),
    hasViolation: hasViolationLine(res.output, fileName, new RegExp(`127\\.0\\.0\\.1:${String(server.port)}`, "u")),
  }, res.output).toEqual({
    nonZero: true,
    errorCode: "ERR_ORCA_UNIT_PORT_BLOCKED",
    serverConnections: 0,
    hasViolation: true,
  });
});

it("#967 补测：afterAll 中连真端口并吞错：子 vitest 非 0 退出并点名测试文件与目标地址", async ({ signal }) => {
  const ws = await setupWorkspace();
  const fileName = "after-all-port.test.ts";
  const code = [
    'import { Socket } from "node:net";',
    'import { afterAll, it } from "vitest";',
    `const host = ${hostExpr("localhost")};`,
    "const port = 2999 + 1;",
    'afterAll(() => { const s = new Socket(); s.on("error", () => {}); s.connect({ host, port }); });',
    'it("trivial-pass", () => {});',
    "",
  ].join("\n");
  await writeFile(join(ws.root, "tools", fileName), code, "utf8");
  const res = await runProbe(ws, fileName, signal);
  expect({
    nonZero: res.code !== null && res.code !== 0,
    hasViolation: hasViolationLine(res.output, fileName, /localhost:3000|127\.0\.0\.1:3000/u),
  }, res.output).toEqual({ nonZero: true, hasViolation: true });
});

it("#967 补测：同一测试内连多个真端口并吞错：合并报错并同时列出全部目标地址与端口", async ({ signal }) => {
  const ws = await setupWorkspace();
  const fileName = "multi-violations.test.ts";
  const code = [
    'import { Socket } from "node:net";',
    'import { it } from "vitest";',
    `const hostA = ${hostExpr("ipv4")};`,
    `const hostB = ${hostExpr("localhost")};`,
    'it("hits-two-ports", () => {',
    '  const a = new Socket(); a.on("error", () => {}); a.connect(2999 + 1, hostA);',
    '  const b = new Socket(); b.on("error", () => {}); b.connect({ host: hostB, port: 3000 + 1 });',
    "});",
    "",
  ].join("\n");
  await writeFile(join(ws.root, "tools", fileName), code, "utf8");
  const res = await runProbe(ws, fileName, signal);
  expect({
    nonZero: res.code !== null && res.code !== 0,
    namesCount: res.output.includes("Blocked 2 TCP connect attempt(s)"),
    hasFirst: hasViolationLine(res.output, fileName, /127\.0\.0\.1:3000/u),
    hasSecond: hasViolationLine(res.output, fileName, /localhost:3001/u),
  }, res.output).toEqual({ nonZero: true, namesCount: true, hasFirst: true, hasSecond: true });
});
