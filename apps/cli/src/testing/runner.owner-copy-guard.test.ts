import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { Server, Socket, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLI_EXIT_CODES, createDefaultCliDeps, runOrcaCli, type CliRuntimeDeps, type ServerLaunchSpec } from "../index.ts";

const OWNER_PORT = 47821;
const TEST_TOKEN = "orcaGuardTestToken0123456789abcdefABCDEFxyz";
const PORT_ZERO_HINT = /(?:\bport\b|ORCA_PORT)[\s=:"'`]*0\b/iu;
const blockedPorts = new Set<number>([OWNER_PORT]);
const attempts: string[] = [];
const restorers: Array<() => void> = [];
let tmp = "";

function portOf(args: readonly unknown[]): number {
  let first: unknown = args[0];
  if (Array.isArray(first)) first = first[0];
  if (typeof first === "object" && first !== null && "port" in first) return Number(first.port);
  if (typeof first === "number" || typeof first === "string") return Number(first);
  return Number.NaN;
}

function patchNetMethod(proto: object, name: "connect" | "listen", onBlocked: (self: unknown) => unknown): void {
  const original: unknown = Reflect.get(proto, name);
  if (typeof original !== "function") throw new Error(`net ${name} is not a function`);
  Object.defineProperty(proto, name, {
    configurable: true,
    writable: true,
    value: function patched(this: unknown, ...args: unknown[]): unknown {
      const port = portOf(args);
      if (blockedPorts.has(port)) {
        attempts.push(`${name} ${String(port)}`);
        return onBlocked(this);
      }
      const result: unknown = Reflect.apply(original, this, args);
      return result;
    },
  });
  restorers.push(() => {
    Object.defineProperty(proto, name, { configurable: true, writable: true, value: original });
  });
}

function blockedError(code: string): Error {
  return Object.assign(new Error(`blocked by the #205 test seatbelt (${code})`), { code });
}

function listenOnZero(onConnection: () => void): Promise<Server> {
  const server = createServer((socket) => {
    onConnection();
    socket.destroy();
  });
  return new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => { done(server); });
  });
}

function portOfServer(server: Server): number {
  const addr = server.address();
  return typeof addr === "object" && addr !== null ? addr.port : 0;
}

function closeServer(server: Server): Promise<void> {
  return new Promise((done) => { server.close(() => { done(); }); });
}

async function canReach(url: string): Promise<boolean> {
  try {
    await fetch(url);
    return true;
  } catch (err: unknown) {
    if (err instanceof TypeError) return false;
    throw err;
  }
}

async function installSeatbeltWithSelfTest(): Promise<void> {
  patchNetMethod(Socket.prototype, "connect", (self) => {
    if (self instanceof Socket) process.nextTick(() => { self.destroy(blockedError("ECONNREFUSED")); });
    return self;
  });
  patchNetMethod(Server.prototype, "listen", (self) => {
    if (self instanceof Server) process.nextTick(() => { self.emit("error", blockedError("EACCES")); });
    return self;
  });
  let canaryConnections = 0;
  const canary = await listenOnZero(() => { canaryConnections += 1; });
  const canaryPort = portOfServer(canary);
  blockedPorts.add(canaryPort);
  const reached = await canReach(`http://127.0.0.1:${String(canaryPort)}/`);
  await closeServer(canary);
  if (reached || canaryConnections > 0 || !attempts.includes(`connect ${String(canaryPort)}`)) {
    throw new Error("本进程里拦 47821 的自检没过，不往下跑");
  }
  attempts.splice(0);
}

async function writeFakeManagers(binDir: string, logFile: string): Promise<void> {
  await mkdir(binDir, { recursive: true });
  for (const name of ["systemctl", "launchctl", "loginctl"]) {
    const file = join(binDir, name);
    await writeFile(file, `#!/bin/sh\nprintf '%s %s\\n' "$(basename "$0")" "$*" >> '${logFile}'\nexit 0\n`, { mode: 0o755 });
    await chmod(file, 0o755);
  }
}

async function listFiles(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return [];
    throw err;
  }
}

async function fileExists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return false;
    throw err;
  }
}

async function managerCalls(): Promise<string[]> {
  return (await fileExists(join(tmp, "managers.log"))) ? (await readFile(join(tmp, "managers.log"), "utf8")).split("\n").filter(Boolean) : [];
}

function baseEnv(): Record<string, string> {
  return {
    HOME: join(tmp, "home"),
    XDG_CONFIG_HOME: join(tmp, "xdg", "config"),
    XDG_DATA_HOME: join(tmp, "xdg", "data"),
    XDG_STATE_HOME: join(tmp, "xdg", "state"),
    XDG_CACHE_HOME: join(tmp, "xdg", "cache"),
    XDG_RUNTIME_DIR: join(tmp, "run"),
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(tmp, "run", "no-such-bus")}`,
    PATH: process.env["PATH"] ?? "",
    ORCA_LANG: "en",
    ORCA_TOKEN: TEST_TOKEN,
  };
}

function realDeps(env: Readonly<Record<string, string>>, stderr: string[]): CliRuntimeDeps {
  return createDefaultCliDeps({ env, writeStdout: () => undefined, writeStderr: (text) => { stderr.push(text); } });
}

async function requireGuardInProcess(): Promise<void> {
  const ran = join(tmp, "stub-ran");
  const stub = join(tmp, "stub.mjs");
  await writeFile(stub, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(ran)}, "ran");\n`);
  const stderr: string[] = [];
  const env = { ...baseEnv(), ORCA_HOME: join(tmp, "probe-iso"), ORCA_SERVER_ENTRY: stub };
  const code = await runOrcaCli(["serve", "--port", String(OWNER_PORT)], realDeps(env, stderr));
  if (code === CLI_EXIT_CODES.OK || (await fileExists(ran)) || !stderr.join("").includes("verify:real")) {
    throw new Error(`守门没生效（进程内 orca serve --port 47821 没被拦下），不往下走：${stderr.join("")}`);
  }
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "orca-guard-205-unit-"));
  await mkdir(join(tmp, "home"), { recursive: true });
  await mkdir(join(tmp, "run"), { recursive: true });
  await writeFakeManagers(join(tmp, "fakebin"), join(tmp, "managers.log"));
  for (const key of ["ORCA_HOME", "ORCA_DATA_DIR", "ORCA_STATE_DIR", "ORCA_LOG_DIR", "ORCA_PORT", "ORCA_URL", "ORCA_TOKEN", "ORCA_TOKEN_FILE", "ORCA_OWNER_TOKEN", "ORCA_SERVER_ENTRY"]) {
    vi.stubEnv(key, undefined);
  }
  for (const [key, value] of Object.entries(baseEnv())) vi.stubEnv(key, value);
  vi.stubEnv("PATH", `${join(tmp, "fakebin")}:${process.env["PATH"] ?? ""}`);
  vi.stubEnv("ORCA_ISOLATED_RUN", "1");
  await installSeatbeltWithSelfTest();
});

afterEach(async () => {
  for (const restore of restorers.splice(0).reverse()) restore();
  blockedPorts.clear();
  blockedPorts.add(OWNER_PORT);
  attempts.splice(0);
  vi.unstubAllEnvs();
  if (tmp.startsWith(`${tmpdir()}${sep}orca-guard-205-unit-`)) await rm(tmp, { recursive: true, force: true });
});

describe("#205 1f 进程内：测试进程自己设上标记，用真的适配器", () => {
  it("#205 1f 连 47821（没设 ORCA_HOME 时的默认端口）：发请求之前被拒，报错写明端口和怎么改", async () => {
    await requireGuardInProcess();
    const stderr: string[] = [];
    const code = await runOrcaCli(["agents", "list"], realDeps(baseEnv(), stderr));
    const text = stderr.join("");
    expect(code).not.toBe(CLI_EXIT_CODES.OK);
    expect(text).toContain("47821");
    expect(text).toContain("verify:real");
    expect(text).toMatch(PORT_ZERO_HINT);
    expect(attempts).toEqual([]);
  });

  it("#205 1f 装默认服务名 orca-board：调服务管理器、写单元文件之前被拒，报错写明服务名和怎么改", async () => {
    await requireGuardInProcess();
    const idle = await listenOnZero(() => undefined);
    const port = portOfServer(idle);
    await closeServer(idle);
    const stderr: string[] = [];
    const code = await runOrcaCli(["service", "install", "--port", String(port), "--timeout-ms", "500"], realDeps(baseEnv(), stderr));
    const text = stderr.join("");
    expect(code).not.toBe(CLI_EXIT_CODES.OK);
    expect(text).toContain("orca-board");
    expect(text).toContain("verify:real");
    expect(text).toContain("ORCA_HOME");
    expect(await managerCalls()).toEqual([]);
    expect(await listFiles(join(tmp, "xdg", "config", "systemd", "user"))).toEqual([]);
    expect(await listFiles(join(tmp, "home", "Library", "LaunchAgents"))).toEqual([]);
    expect(attempts).toEqual([]);
  });
});

describe("#205 3 没设标记：行为跟现在一样", () => {
  it("#205 3 orca serve 带假启动器时算出 47821", async () => {
    vi.stubEnv("ORCA_ISOLATED_RUN", undefined);
    const launches: ServerLaunchSpec[] = [];
    const deps = createDefaultCliDeps({
      env: baseEnv(),
      writeStdout: () => undefined,
      writeStderr: () => undefined,
      launchServer: (spec) => {
        launches.push(spec);
        return Promise.resolve(0);
      },
    });
    expect(await runOrcaCli(["serve"], deps)).toBe(CLI_EXIT_CODES.OK);
    expect(launches.map((spec) => spec.port)).toEqual([OWNER_PORT]);
  });
});
