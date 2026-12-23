/**
 * Temporary sandbox for the owner-copy guard (#205) real-process tests: HOME, XDG dirs and
 * XDG_RUNTIME_DIR live in a fresh temp dir, DBUS_SESSION_BUS_ADDRESS points nowhere, PATH starts with
 * fake systemctl/launchctl/loginctl/hc/tailscale, and every node child process preloads the seatbelt.
 * The seatbelt is self-tested against a canary dir and a canary port held here before the first sandbox of this
 * process is handed out; cleaning a sandbox up first stops every process that was started from it.
 */
import { spawn } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseJson } from "@orca-board/contract";
import { DEFAULT_DARWIN_LABEL, DEFAULT_SERVICE_NAME } from "@orca-board/host-runtime";
import { z } from "zod";
import { seatbeltSelfTestSource, seatbeltSource, stopSandboxProcesses } from "./owner-copy-seatbelt.e2e-helper.ts";

export const OWNER_PORT = 47821;
export const MARKER = "ORCA_ISOLATED_RUN";
const RUN_TIMEOUT_MS = 9_000;
const SANDBOX_PREFIX = "orca-guard-205-";

export interface OwnerCopyPaths {
  readonly home: string;
  readonly configDir: string;
  readonly configFile: string;
  readonly credentialFile: string;
  readonly dataDir: string;
  readonly stateDir: string;
  readonly logDir: string;
  readonly unitFile: string;
  readonly plistFile: string;
}

/** The owner's copy, always derived from the OS account home (never from HOME). */
export function ownerCopyPaths(): OwnerCopyPaths {
  const home = userInfo().homedir;
  const configDir = join(home, ".config", "orca-board");
  const stateDir = join(home, ".local", "state", "orca-board");
  return {
    home,
    configDir,
    configFile: join(configDir, "config.toml"),
    credentialFile: join(configDir, "owner-credential.json"),
    dataDir: join(home, ".local", "share", "orca-board"),
    stateDir,
    logDir: join(stateDir, "logs"),
    unitFile: join(home, ".config", "systemd", "user", "orca-board.service"),
    plistFile: join(home, "Library", "LaunchAgents", "io.orca-board.server.plist"),
  };
}

export interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export function runNode(args: readonly string[], env: Readonly<Record<string, string>>): Promise<RunResult> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [...args], { env: { ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, RUN_TIMEOUT_MS);
    child.stdout.on("data", (c: Buffer) => { stdout += c.toString("utf8"); });
    child.stderr.on("data", (c: Buffer) => { stderr += c.toString("utf8"); });
    child.once("error", (err) => { clearTimeout(timer); fail(err); });
    child.once("close", (code) => { clearTimeout(timer); done({ code, stdout, stderr, timedOut }); });
  });
}

export interface RecordingServer {
  readonly port: number;
  readonly connections: () => number;
  readonly close: () => Promise<void>;
}

/** A TCP listener on 127.0.0.1:0 that only counts and drops connections. */
export function startRecordingServer(): Promise<RecordingServer> {
  let count = 0;
  const server: Server = createServer((socket) => {
    count += 1;
    socket.destroy();
  });
  return new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      done({ port, connections: () => count, close: () => new Promise<void>((r) => { server.close(() => { r(); }); }) });
    });
  });
}

export async function freePort(): Promise<number> {
  const held = await startRecordingServer();
  await held.close();
  return held.port;
}

function isNotFound(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ENOENT";
}

async function readLines(file: string): Promise<string[]> {
  try {
    return (await readFile(file, "utf8")).split("\n").filter((line) => line.length > 0);
  } catch (err: unknown) {
    if (isNotFound(err)) return [];
    throw err;
  }
}

export async function listFiles(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).sort();
  } catch (err: unknown) {
    if (isNotFound(err)) return [];
    throw err;
  }
}

export async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (err: unknown) {
    if (isNotFound(err)) return false;
    throw err;
  }
}

export interface GuardSandbox {
  readonly root: string;
  readonly home: string;
  /** An isolated ORCA_HOME inside the sandbox (not created up front). */
  readonly iso: string;
  readonly xdgConfig: string;
  readonly xdgState: string;
  readonly fakeHc: string;
  /** Safe base environment for child processes; it never carries the isolated-run marker. */
  readonly env: Readonly<Record<string, string>>;
  readonly recordFile: string;
  readonly managerLog: string;
  /** Stops every process started from this sandbox, then deletes it. */
  readonly cleanup: () => Promise<void>;
}

export async function seatbeltMark(sb: GuardSandbox): Promise<number> {
  return (await readLines(sb.recordFile)).length;
}

/** Seatbelt records since `mark`: how many node processes loaded it, and every blocked owner-copy access. */
export async function seatbeltSince(sb: GuardSandbox, mark: number): Promise<{ readonly loads: number; readonly violations: readonly string[] }> {
  const lines = (await readLines(sb.recordFile)).slice(mark);
  return { loads: lines.filter((l) => l.startsWith("load ")).length, violations: lines.filter((l) => !l.startsWith("load ")) };
}

export function managerCalls(sb: GuardSandbox): Promise<string[]> {
  return readLines(sb.managerLog);
}

function shQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Stateful POSIX sh stand-in for `launchctl` (tracks loaded `<domain>/<label>` jobs in `stateDir`). */
export function buildFakeLaunchctl(logFile: string, stateDir: string, rejectDefault = false): string {
  const guard = rejectDefault
    ? `for a in "$@"; do case "$a" in ${DEFAULT_SERVICE_NAME}.service|*${DEFAULT_DARWIN_LABEL}*) exit 1 ;; esac; done\n`
    : "";
  return `#!/bin/sh
printf '%s %s\\n' "$(basename "$0")" "$*" >> ${shQuote(logFile)}
${guard}sd=${shQuote(stateDir)}
case "$1" in
  print) case "$2" in */*/*) k=$(printf '%s' "$2" | tr '/' '_'); [ -f "$sd/$k" ] && { printf '\\tstate = running\\n'; exit 0; }; exit 113 ;; *) printf 'domain ok\\n'; exit 0 ;; esac ;;
  bootstrap) k=$(printf '%s/%s' "$2" "$(basename "$3" .plist)" | tr '/' '_'); mkdir -p "$sd"; : > "$sd/$k"; exit 0 ;;
  bootout) rm -f "$sd/$(printf '%s' "$2" | tr '/' '_')"; exit 0 ;;
esac
exit 0
`;
}

export async function writeExecutable(path: string, text: string): Promise<string> {
  await writeFile(path, text, { encoding: "utf8", mode: 0o755 });
  await chmod(path, 0o755);
  return path;
}

const FAKE_HC = [
  "#!/usr/bin/env node",
  'import { createInterface } from "node:readline";',
  "const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');",
  "createInterface({ input: process.stdin }).on('line', (line) => {",
  "  if (!line.trim()) return;",
  "  const { id, method } = JSON.parse(line);",
  "  if (method === 'events.subscribe') reply(id, { seq: 1, terminals: [] });",
  "  else if (method === 'terminal.list') reply(id, { terminals: [], hidden_finished: 0, machines: [] });",
  "  else if (method === 'machine.list') reply(id, { machines: [] });",
  "  else reply(id, {});",
  "});",
  "",
].join("\n");

/** A Tailscale that is installed but switched off: same answer every time, without asking the host's daemon. */
const FAKE_TAILSCALE = `#!/bin/sh
case "$*" in
  "status --json") printf '{"BackendState":"Stopped"}\\n' ;;
  "serve status --json") printf '{}\\n' ;;
  *) printf 'fake tailscale: unsupported: %s\\n' "$*" >&2; exit 1 ;;
esac
`;

async function selfTestSeatbelt(root: string, env: Readonly<Record<string, string>>, canary: RecordingServer): Promise<void> {
  const canaryDir = join(root, "canary");
  const run = await runNode(["--input-type=module", "-e", seatbeltSelfTestSource(canaryDir, canary.port)], env);
  const outcome = run.code === 0 ? parseJson(run.stdout, z.array(z.string())) : [];
  const record = (await readLines(join(root, "seatbelt.log"))).join("\n");
  const ok =
    outcome.join(",") === "write-EACCES,listen-EACCES,fetch-ECONNREFUSED" &&
    canary.connections() === 0 &&
    !(await exists(join(canaryDir, "w"))) &&
    record.includes(`listen ${String(canary.port)}`) &&
    record.includes(`connect ${String(canary.port)}`);
  if (!ok) {
    throw new Error(`seatbelt self-test failed; refusing to run anything that could reach the owner's copy: ${JSON.stringify({ outcome, stderr: run.stderr, record })}`);
  }
}

let seatbeltProof: Promise<void> | undefined;

/**
 * Runs the self-test for the first sandbox of this process and shares the result with later ones: the seatbelt's code is
 * the same in all of them. Only a pass is kept; after a failure the next sandbox is tested again from scratch.
 */
async function requireWorkingSeatbelt(root: string, env: Readonly<Record<string, string>>, canary: RecordingServer): Promise<void> {
  const proof = seatbeltProof ??= selfTestSeatbelt(root, env, canary);
  try {
    await proof;
  } catch (err: unknown) {
    if (seatbeltProof === proof) seatbeltProof = undefined;
    throw err;
  }
}

async function populateSandbox(root: string, canary: RecordingServer, cleanup: () => Promise<void>): Promise<GuardSandbox> {
  const d = (...parts: string[]): string => join(root, ...parts);
  for (const dir of ["home", "xdg/config", "xdg/data", "xdg/state", "xdg/cache", "run", "fakebin", "canary", "launchd-state"]) {
    await mkdir(d(dir), { recursive: true, mode: 0o700 });
  }
  const owner = ownerCopyPaths();
  const seatbelt = await writeExecutable(d("seatbelt.mjs"), seatbeltSource({
    recordFile: d("seatbelt.log"),
    ports: [OWNER_PORT, canary.port],
    trees: [owner.configDir, owner.dataDir, owner.stateDir, d("canary")],
    filePrefixes: [owner.unitFile, owner.plistFile],
  }));
  const managerScript = `#!/bin/sh\nprintf '%s %s\\n' "$(basename "$0")" "$*" >> ${shQuote(d("managers.log"))}\nexit 0\n`;
  for (const name of ["systemctl", "loginctl"]) await writeExecutable(d("fakebin", name), managerScript);
  await writeExecutable(d("fakebin", "launchctl"), buildFakeLaunchctl(d("managers.log"), d("launchd-state")));
  await writeExecutable(d("fakebin", "hc"), FAKE_HC);
  await writeExecutable(d("fakebin", "tailscale"), FAKE_TAILSCALE);
  const env: Record<string, string> = {
    PATH: `${d("fakebin")}:${process.env["PATH"] ?? "/usr/bin:/bin"}`,
    HOME: d("home"),
    XDG_CONFIG_HOME: d("xdg/config"),
    XDG_DATA_HOME: d("xdg/data"),
    XDG_STATE_HOME: d("xdg/state"),
    XDG_CACHE_HOME: d("xdg/cache"),
    XDG_RUNTIME_DIR: d("run"),
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${d("run", "no-such-bus")}`,
    HC_SESSION: `orca-guard-205-${String(process.pid)}-${String(canary.port)}`,
    ORCA_LANG: "en",
    NODE_OPTIONS: `--import=${pathToFileURL(seatbelt).href}`,
  };
  await requireWorkingSeatbelt(root, env, canary);
  return {
    root, home: d("home"), iso: d("iso"), xdgConfig: d("xdg/config"), xdgState: d("xdg/state"),
    fakeHc: await writeExecutable(d("fake-hc"), FAKE_HC), env,
    recordFile: d("seatbelt.log"), managerLog: d("managers.log"), cleanup,
  };
}

export async function createGuardSandbox(): Promise<GuardSandbox> {
  const root = await mkdtemp(join(tmpdir(), SANDBOX_PREFIX));
  const canary = await startRecordingServer();
  const cleanup = async (): Promise<void> => {
    try {
      await stopSandboxProcesses(root);
    } finally {
      await canary.close();
    }
    if (root.startsWith(`${tmpdir()}${sep}${SANDBOX_PREFIX}`)) await rm(root, { recursive: true, force: true });
  };
  try {
    return await populateSandbox(root, canary, cleanup);
  } catch (err: unknown) {
    await cleanup();
    throw err;
  }
}
