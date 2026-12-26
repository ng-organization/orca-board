import { spawn } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { delimiter, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_DARWIN_LABEL, DEFAULT_SERVICE_NAME } from "@orca-board/host-runtime";
import { seatbeltPreload, seatbeltSelfTest } from "./real-verify.seatbelt.acceptance.e2e-helper.ts";

export const OWNER_PORT = 47821;
const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const PREFIX = "orca-verify-215-";
const RUN_TIMEOUT_MS = 15_000;
const LISTENING_RE = /listening on http:\/\/127\.0\.0\.1:(\d+)\//u;

export interface OwnerCopy {
  readonly configDir: string;
  readonly dataDir: string;
  readonly stateDir: string;
  readonly logDir: string;
}

export function ownerCopy(): OwnerCopy {
  const home = userInfo().homedir;
  const stateDir = join(home, ".local", "state", "orca-board");
  return {
    configDir: join(home, ".config", "orca-board"),
    dataDir: join(home, ".local", "share", "orca-board"),
    stateDir,
    logDir: join(stateDir, "logs"),
  };
}

export interface Sandbox {
  readonly root: string;
  readonly home: string;
  readonly xdgConfig: string;
  readonly xdgData: string;
  readonly xdgState: string;
  readonly xdgCache: string;
  readonly verifyRoot: string;
  readonly unitDir: string;
  readonly launchAgentsDir: string;
  readonly serviceDir: string;
  readonly env: Readonly<Record<string, string>>;
  readonly recordFile: string;
  readonly managerLog: string;
  readonly cleanup: () => Promise<void>;
}

function isCode(err: unknown, code: string): boolean {
  return err instanceof Error && "code" in err && err.code === code;
}

async function readLines(file: string): Promise<string[]> {
  try {
    return (await readFile(file, "utf8")).split("\n").filter((line) => line.length > 0);
  } catch (err: unknown) {
    if (isCode(err, "ENOENT")) return [];
    throw err;
  }
}

export async function listDir(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).sort();
  } catch (err: unknown) {
    if (isCode(err, "ENOENT")) return [];
    throw err;
  }
}

export async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (err: unknown) {
    if (isCode(err, "ENOENT")) return false;
    throw err;
  }
}

async function writeExecutable(path: string, text: string): Promise<string> {
  await writeFile(path, text, { encoding: "utf8", mode: 0o755 });
  await chmod(path, 0o755);
  return path;
}

interface Canary {
  readonly port: number;
  readonly connections: () => number;
  readonly close: () => Promise<void>;
}

function startCanary(): Promise<Canary> {
  let count = 0;
  const server = createServer((socket) => {
    count += 1;
    socket.destroy();
  });
  return new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      done({
        port: typeof addr === "object" && addr !== null ? addr.port : 0,
        connections: () => count,
        close: () => new Promise<void>((r) => { server.close(() => { r(); }); }),
      });
    });
  });
}

export async function freePort(): Promise<number> {
  const held = await startCanary();
  await held.close();
  return held.port;
}

function shQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const OWNER_DEFAULT_CASE_PATTERN = `${DEFAULT_SERVICE_NAME}.service|*${DEFAULT_DARWIN_LABEL}*`;

function fakeManagerHeader(logFile: string): string {
  return `#!/bin/sh\nprintf '%s %s\\n' "$(basename "$0")" "$*" >> ${shQuote(logFile)}\nfor arg in "$@"; do case "$arg" in ${OWNER_DEFAULT_CASE_PATTERN}) exit 1 ;; esac; done\n`;
}

function fakeManager(logFile: string): string {
  return `${fakeManagerHeader(logFile)}exit 0\n`;
}

function fakeLaunchctl(logFile: string, stateDir: string): string {
  return `${fakeManagerHeader(logFile)}state_dir=${shQuote(stateDir)}
if [ "$1" = "print" ]; then
  case "$2" in */*/*) key=$(printf "%s" "$2" | tr "/" "_"); if [ -f "$state_dir/$key" ]; then printf "\\tstate = running\\n"; exit 0; fi; exit 113 ;; *) printf "domain ok\\n"; exit 0 ;; esac
elif [ "$1" = "bootstrap" ]; then
  mkdir -p "$state_dir" && : > "$state_dir/$(printf "%s/%s" "$2" "$(basename "$3" .plist)" | tr "/" "_")"
elif [ "$1" = "bootout" ]; then
  rm -f "$state_dir/$(printf "%s" "$2" | tr "/" "_")"
fi
exit 0
`;
}

const FAKE_HC = `#!/usr/bin/env node
import { createInterface } from "node:readline";
const results = { "events.subscribe": { seq: 1, terminals: [] }, "terminal.list": { terminals: [], hidden_finished: 0, machines: [] }, "machine.list": { machines: [] } };
createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() === "") return;
  const msg = JSON.parse(line);
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: results[msg.method] ?? {} }) + "\\n");
});
`;

async function populate(root: string, canary: Canary, cleanup: () => Promise<void>): Promise<Sandbox> {
  const p = (...parts: string[]): string => join(root, ...parts);
  for (const dir of ["home", "xdg/config", "xdg/data", "xdg/state", "xdg/cache", "run", "fakebin", "canary", "launchd-state"]) {
    await mkdir(p(dir), { recursive: true, mode: 0o700 });
  }
  const sysHome = userInfo().homedir;
  const owner = ownerCopy();
  const preload = p("seatbelt.mjs");
  await writeFile(preload, seatbeltPreload({
    record: p("seatbelt.log"),
    ports: [OWNER_PORT, canary.port],
    trees: [owner.configDir, owner.dataDir, owner.stateDir, join(sysHome, ".cache", "orca-board-verify"), p("canary")],
    prefixes: [join(sysHome, ".config", "systemd", "user", "orca-board"), join(sysHome, "Library", "LaunchAgents", "io.orca-board.")],
  }), "utf8");
  for (const name of ["systemctl", "loginctl"]) await writeExecutable(p("fakebin", name), fakeManager(p("managers.log")));
  await writeExecutable(p("fakebin", "launchctl"), fakeLaunchctl(p("managers.log"), p("launchd-state")));
  await writeExecutable(p("fakebin", "hc"), FAKE_HC);
  const env: Record<string, string> = {
    PATH: `${p("fakebin")}${delimiter}${process.env["PATH"] ?? "/usr/bin:/bin"}`,
    HOME: p("home"),
    XDG_CONFIG_HOME: p("xdg/config"),
    XDG_DATA_HOME: p("xdg/data"),
    XDG_STATE_HOME: p("xdg/state"),
    XDG_CACHE_HOME: p("xdg/cache"),
    XDG_RUNTIME_DIR: p("run"),
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${p("run", "no-such-bus")}`,
    HC_SESSION: `${PREFIX}${String(process.pid)}-${String(canary.port)}`,
    ORCA_HC_BIN: p("fakebin", "hc"),
    ORCA_LANG: "en",
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
  };
  await selfTest(p("canary"), p("seatbelt.log"), env, canary);
  const unitDir = p("xdg/config", "systemd", "user");
  const launchAgentsDir = p("home", "Library", "LaunchAgents");
  return {
    root, home: p("home"), xdgConfig: p("xdg/config"), xdgData: p("xdg/data"), xdgState: p("xdg/state"), xdgCache: p("xdg/cache"),
    verifyRoot: p("xdg/cache", "orca-board-verify"), unitDir, launchAgentsDir,
    serviceDir: process.platform === "darwin" ? launchAgentsDir : unitDir,
    env, recordFile: p("seatbelt.log"), managerLog: p("managers.log"), cleanup,
  };
}

async function selfTest(canaryDir: string, record: string, env: Readonly<Record<string, string>>, canary: Canary): Promise<void> {
  const run = await runProcess(process.execPath, ["--input-type=module", "-e", seatbeltSelfTest(canaryDir, canary.port)], env, false);
  const recorded = (await readLines(record)).join("\n");
  const ok = run.stdout === "write:EACCES,listen:EACCES,fetch:ECONNREFUSED" &&
    canary.connections() === 0 &&
    !(await exists(join(canaryDir, "probe"))) &&
    recorded.includes(`listen ${String(canary.port)}`) &&
    recorded.includes(`connect ${String(canary.port)}`);
  if (!ok) {
    throw new Error(`seatbelt self-test failed; refusing to run anything that could reach the owner's copy: ${JSON.stringify({ run, recorded })}`);
  }
}

export async function createSandbox(): Promise<Sandbox> {
  const tmpRoot = await realpath(tmpdir());
  const root = await realpath(await mkdtemp(join(tmpRoot, PREFIX)));
  const canary = await startCanary();
  const cleanup = async (): Promise<void> => {
    await canary.close();
    if (root.startsWith(`${tmpRoot}${sep}${PREFIX}`)) await rm(root, { recursive: true, force: true });
  };
  try {
    return await populate(root, canary, cleanup);
  } catch (err: unknown) {
    await cleanup();
    throw err;
  }
}

export interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (err: unknown) {
    if (!isCode(err, "ESRCH")) throw err;
  }
}

function runProcess(cmd: string, args: readonly string[], env: Readonly<Record<string, string>>, group: boolean): Promise<RunResult> {
  return new Promise((done, fail) => {
    const child = spawn(cmd, [...args], { cwd: REPO_ROOT, env: { ...env }, stdio: ["ignore", "pipe", "pipe"], detached: group });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const signal = AbortSignal.timeout(RUN_TIMEOUT_MS);
    const onTimeout = (): void => {
      timedOut = true;
      if (group) killGroup(child.pid);
      else child.kill("SIGKILL");
    };
    signal.addEventListener("abort", onTimeout, { once: true });
    child.stdout.on("data", (c: Buffer) => { stdout += c.toString("utf8"); });
    child.stderr.on("data", (c: Buffer) => { stderr += c.toString("utf8"); });
    child.once("error", (err) => { signal.removeEventListener("abort", onTimeout); fail(err); });
    child.once("close", (code) => {
      signal.removeEventListener("abort", onTimeout);
      if (group) killGroup(child.pid);
      done({ code, stdout, stderr, timedOut });
    });
  });
}

function entryArgs(args: readonly string[]): string[] {
  return ["--silent", "run", "verify:real", "--", ...args];
}

export function runEntry(sb: Sandbox, args: readonly string[], extraEnv: Readonly<Record<string, string>> = {}): Promise<RunResult> {
  return runProcess("pnpm", entryArgs(args), { ...sb.env, ...extraEnv }, true);
}

export interface StartedEntry {
  readonly port: number | null;
  readonly output: () => string;
  readonly stop: () => Promise<void>;
}

export function startEntry(sb: Sandbox, args: readonly string[]): Promise<StartedEntry> {
  const child = spawn("pnpm", entryArgs(args), { cwd: REPO_ROOT, env: { ...sb.env }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let output = "";
  const closed = new Promise<void>((r) => { child.once("close", () => { r(); }); });
  const stop = async (): Promise<void> => {
    killGroup(child.pid);
    await closed;
  };
  return new Promise((done) => {
    const signal = AbortSignal.timeout(RUN_TIMEOUT_MS);
    const finish = (port: number | null): void => {
      signal.removeEventListener("abort", onTimeout);
      done({ port, output: () => output, stop });
    };
    function onTimeout(): void { finish(null); }
    signal.addEventListener("abort", onTimeout, { once: true });
    const onData = (c: Buffer): void => {
      output += c.toString("utf8");
      const port = LISTENING_RE.exec(output)?.[1];
      if (port !== undefined) finish(Number(port));
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("close", () => { finish(null); });
  });
}

export async function recordMark(sb: Sandbox): Promise<number> {
  return (await readLines(sb.recordFile)).length;
}

export interface SeatbeltRecords {
  readonly loads: readonly string[];
  readonly violations: readonly string[];
}

export async function recordsSince(sb: Sandbox, mark: number): Promise<SeatbeltRecords> {
  const lines = (await readLines(sb.recordFile)).slice(mark);
  return { loads: lines.filter((l) => l.startsWith("load ")), violations: lines.filter((l) => !l.startsWith("load ")) };
}

export function managerCalls(sb: Sandbox): Promise<string[]> {
  return readLines(sb.managerLog);
}

export async function createdUnderCache(sb: Sandbox): Promise<string[]> {
  return (await listDir(sb.xdgCache)).filter((name) => name !== "pnpm");
}
