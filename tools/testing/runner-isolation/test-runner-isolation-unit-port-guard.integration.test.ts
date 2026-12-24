// #967 审查补测：覆盖延迟连接不卡死收尾、零真实连接 + 错误码断言、afterAll 与多条违规合并。
// #1586：子 vitest 按「靠哪条路判红」分三次起，各在自己那组的 beforeAll 里跑一次，各条 it 只核自己那份小测试的结果。
//   三条路：每条测试后（afterEach）、整份文件后（afterAll）、全跑完后的收尾（读落盘的记录）。
//   不同路的不放进同一次：退出码是整次共用的，混在一起时一条路失灵会被另一条路的非 0 退出遮住。
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AFTER_ALL_PROBE_SOURCE,
  MULTI_VIOLATIONS_PROBE_SOURCE,
  delayedProbeSource,
  stopHookProbeSource,
  zeroConnectProbeSource,
} from "../boundary-rules/unit-port-guard-probes.integration-helper.ts";
import { resolveDefaultCompileCacheDir } from "../temp-cleanup/temp-cleanup-config.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const VITEST_BIN = join(REPO_ROOT, "node_modules", "vitest", "vitest.mjs");
const TEMP_PREFIX = "orca-967-guard-gap-";
/** 比准备步骤的 10 秒时限短一点：子 vitest 卡住时先由它报错并带上已有输出，不会只剩一句准备步骤超时。 */
const CHILD_TIMEOUT_MS = 9_000;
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

type Cleanups = Array<() => Promise<void>>;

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

async function setupWorkspace(cleanups: Cleanups): Promise<ChildWorkspace> {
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

/** 一次子 vitest 跑完给定的几份小测试；收尾时还没退出的先杀掉、等它真退出，再删目录。 */
function runProbes(ws: ChildWorkspace, fileNames: readonly string[], cleanups: Cleanups): Promise<ChildOutcome> {
  const startedAt = Date.now();
  const stop = new AbortController();
  const args = [VITEST_BIN, "run", "--config", join(ws.root, "vitest.config.mjs"), "--root", ws.root, ...fileNames];
  const child = spawn(process.execPath, args, {
    cwd: ws.root,
    env: ws.env,
    stdio: ["ignore", "pipe", "pipe"],
    signal: AbortSignal.any([stop.signal, AbortSignal.timeout(CHILD_TIMEOUT_MS)]),
    killSignal: "SIGKILL",
  });
  const closed = new Promise<void>((done) => {
    child.once("close", () => {
      done();
    });
  });
  cleanups.push(async () => {
    stop.abort();
    if (child.pid !== undefined) await closed;
  });
  return new Promise((done, fail) => {
    let output = "";
    const push = (chunk: Buffer): void => {
      output += chunk.toString("utf8");
    };
    child.stdout.on("data", push);
    child.stderr.on("data", push);
    child.once("error", (err) => {
      const spent = String(Date.now() - startedAt);
      fail(new Error(`子 vitest 没跑完（${fileNames.join("、")}，过了 ${spent} 毫秒）：${err.message}\n已有输出：\n${output}`, { cause: err }));
    });
    child.once("close", (code) => {
      done({ code, output, elapsedMs: Date.now() - startedAt });
    });
  });
}

interface RouteRun<Extra> {
  readonly ws: ChildWorkspace;
  readonly res: ChildOutcome;
  readonly extra: Extra;
}

interface RoutePlan<Extra> {
  /** 小测试文件名到源码。 */
  readonly probes: Readonly<Record<string, string>>;
  readonly extra: Extra;
}

/** 在当前 describe 里登记准备和收尾：准备时写好这一组的小测试、起一次子 vitest；返回取结果的函数。 */
function useRouteRun<Extra>(plan: (ws: ChildWorkspace, cleanups: Cleanups) => Promise<RoutePlan<Extra>>): () => RouteRun<Extra> {
  const cleanups: Cleanups = [];
  let run: RouteRun<Extra> | undefined;
  beforeAll(async () => {
    const ws = await setupWorkspace(cleanups);
    const { probes, extra } = await plan(ws, cleanups);
    for (const [fileName, source] of Object.entries(probes)) await writeFile(join(ws.root, "tools", fileName), source, "utf8");
    run = { ws, res: await runProbes(ws, Object.keys(probes), cleanups), extra };
  });
  afterAll(async () => {
    for (let fn = cleanups.pop(); fn !== undefined; fn = cleanups.pop()) await fn();
  });
  return () => {
    if (run === undefined) throw new Error("准备步骤没有跑出子 vitest 的结果");
    return run;
  };
}

async function startCountingServer(cleanups: Cleanups): Promise<{ readonly port: number; readonly connections: () => number }> {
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

interface CloseObservation {
  readonly fired: boolean;
  readonly nonZero: boolean;
  readonly hasViolation: boolean;
  readonly noWorkerHang: boolean;
  readonly fastFinish: boolean;
  readonly leftoverRunDirs: readonly string[];
}

const CAUGHT_AT_CLOSE: CloseObservation = {
  fired: true,
  nonZero: true,
  hasViolation: true,
  noWorkerHang: true,
  fastFinish: true,
  leftoverRunDirs: [],
};

describe("全跑完后的收尾判红：测试和文件都已通过，只剩落盘的记录", () => {
  const delayedFileName = (scheduler: "setTimeout" | "setImmediate"): string => `delayed-${scheduler.toLowerCase()}.test.ts`;
  const stopFileName = "delayed-on-stop.test.ts";
  const getRun = useRouteRun((ws) => {
    const marker = (name: string): string => join(ws.evidenceDir, name);
    return Promise.resolve({
      probes: {
        [delayedFileName("setTimeout")]: delayedProbeSource("setTimeout", marker("setTimeout")),
        [delayedFileName("setImmediate")]: delayedProbeSource("setImmediate", marker("setImmediate")),
        [stopFileName]: stopHookProbeSource(marker("onStop")),
      },
      extra: { marker },
    });
  });

  async function observeAtClose(fileName: string, markerName: string): Promise<CloseObservation> {
    const { ws, res, extra } = getRun();
    return {
      fired: existsSync(extra.marker(markerName)),
      nonZero: res.code !== null && res.code !== 0,
      hasViolation: hasViolationLine(res.output, fileName, /127\.0\.0\.1:3000/u),
      noWorkerHang: !res.output.includes("Failed to terminate forks worker"),
      fastFinish: res.elapsedMs < 8_000,
      leftoverRunDirs: await listLeftoverRunDirs(ws),
    };
  }

  it.for(["setTimeout", "setImmediate"] as const)(
    "#967 补测：最后一条测试用 %s 在测试结束后才连真端口并吞错：非 0 退出、报错行点名文件与地址、无残余目录且快速收尾",
    async (scheduler) => {
      expect(await observeAtClose(delayedFileName(scheduler), scheduler), getRun().res.output).toEqual(CAUGHT_AT_CLOSE);
    },
  );

  it("#967 补测：worker 收到 stop 消息忙 500ms 后才连真端口并吞错：必触发、非 0 退出、报错行点名且无残余目录", async () => {
    expect(await observeAtClose(stopFileName, "onStop"), getRun().res.output).toEqual(CAUGHT_AT_CLOSE);
    // #1729：子 vitest 的编译缓存不许落进用例最后要删的目录（这个位置只有 Linux 会用到）。
    expect(existsSync(resolveDefaultCompileCacheDir(getRun().ws.env, "linux"))).toBe(false);
  });
});

describe("每条测试后（afterEach）判红", () => {
  const zeroFileName = "zero-connect-check.test.ts";
  const multiFileName = "multi-violations.test.ts";
  const getRun = useRouteRun(async (ws, cleanups) => {
    const server = await startCountingServer(cleanups);
    const reportPath = join(ws.evidenceDir, "err-code.txt");
    return {
      probes: {
        [zeroFileName]: zeroConnectProbeSource(server.port, reportPath),
        [multiFileName]: MULTI_VIOLATIONS_PROBE_SOURCE,
      },
      extra: { server, reportPath },
    };
  });

  it("#967 补测：unit 测试连外层真在听的端口：外层收到 0 个连接且错误码为 ERR_ORCA_UNIT_PORT_BLOCKED", async () => {
    const { res, extra: { server, reportPath } } = getRun();
    const seenCode = existsSync(reportPath) ? await readFile(reportPath, "utf8") : "MISSING";
    expect({
      nonZero: res.code !== null && res.code !== 0,
      errorCode: seenCode,
      serverConnections: server.connections(),
      hasViolation: hasViolationLine(res.output, zeroFileName, new RegExp(`127\\.0\\.0\\.1:${String(server.port)}`, "u")),
    }, res.output).toEqual({
      nonZero: true,
      errorCode: "ERR_ORCA_UNIT_PORT_BLOCKED",
      serverConnections: 0,
      hasViolation: true,
    });
  });

  it("#967 补测：同一测试内连多个真端口并吞错：合并报错并同时列出全部目标地址与端口", () => {
    const { res } = getRun();
    expect({
      nonZero: res.code !== null && res.code !== 0,
      namesCount: res.output.includes("Blocked 2 TCP connect attempt(s)"),
      hasFirst: hasViolationLine(res.output, multiFileName, /127\.0\.0\.1:3000/u),
      hasSecond: hasViolationLine(res.output, multiFileName, /localhost:3001/u),
    }, res.output).toEqual({ nonZero: true, namesCount: true, hasFirst: true, hasSecond: true });
  });
});

describe("整份文件后（afterAll）判红", () => {
  const fileName = "after-all-port.test.ts";
  const getRun = useRouteRun(() => Promise.resolve({ probes: { [fileName]: AFTER_ALL_PROBE_SOURCE }, extra: null }));

  it("#967 补测：afterAll 中连真端口并吞错：子 vitest 非 0 退出并点名测试文件与目标地址", () => {
    const { res } = getRun();
    expect({
      nonZero: res.code !== null && res.code !== 0,
      hasViolation: hasViolationLine(res.output, fileName, /localhost:3000|127\.0\.0\.1:3000/u),
    }, res.output).toEqual({ nonZero: true, hasViolation: true });
  });
});
