/**
 * What keeps the child processes of the owner-copy guard tests contained: the "seatbelt" preloaded into them, and
 * stopping all of them before their sandbox is deleted.
 *
 * Source text of a Node `--import` preload ("seatbelt") for child processes in the owner-copy guard tests.
 * In every node process it is loaded into, it refuses and records:
 * - listen/connect on the given ports (any host), through net, http and fetch;
 * - file-system reads/writes and SQLite opens under the given directory trees / file prefixes.
 * Metadata calls (stat, lstat, realpath, access, readlink) stay untouched so path checks still work.
 * It makes the tests safe on code without the guard and gives the evidence that nothing was touched.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const EXIT_TIMEOUT_MS = 5_000;
const POLL_INTERVAL_MS = 5;
/** /proc/<pid>/stat fields after the command name, counted from the process state. */
const STAT_THREADS = 17;
const STAT_START_TICKS = 19;

export interface SeatbeltConfig {
  readonly recordFile: string;
  readonly ports: readonly number[];
  readonly trees: readonly string[];
  readonly filePrefixes: readonly string[];
}

const SINGLE_PATH_FNS = [
  "readFile", "writeFile", "appendFile", "open", "mkdir", "mkdtemp", "rm", "rmdir", "unlink",
  "readdir", "opendir", "truncate", "chmod",
];
const DOUBLE_PATH_FNS = ["rename", "copyFile", "link", "symlink", "cp"];

export function seatbeltSource(config: SeatbeltConfig): string {
  return [
    'import fs from "node:fs";',
    'import net from "node:net";',
    'import { createRequire, syncBuiltinESMExports } from "node:module";',
    'import { resolve, sep } from "node:path";',
    'import { fileURLToPath } from "node:url";',
    `const RECORD = ${JSON.stringify(config.recordFile)};`,
    `const PORTS = new Set(${JSON.stringify(config.ports)});`,
    `const TREES = ${JSON.stringify(config.trees)};`,
    `const FILES = ${JSON.stringify(config.filePrefixes)};`,
    `const SINGLE = ${JSON.stringify(SINGLE_PATH_FNS)};`,
    `const DOUBLE = ${JSON.stringify(DOUBLE_PATH_FNS)};`,
    "const append = fs.appendFileSync;",
    'const note = (line) => { append(RECORD, line + "\\n"); };',
    'note("load " + process.pid + " " + (process.argv[1] ?? ""));',
    "const toPath = (p) => typeof p === 'string' ? p : p instanceof URL ? fileURLToPath(p) : Buffer.isBuffer(p) ? p.toString('utf8') : null;",
    "const hit = (p) => { const s = toPath(p); if (s === null) return false; const a = resolve(s);",
    "  return TREES.some((t) => a === t || a.startsWith(t + sep)) || FILES.some((f) => a.startsWith(f)); };",
    "const denial = (what, p) => { note('fs ' + what + ' ' + toPath(p)); return Object.assign(new Error('seatbelt denied ' + what), { code: 'EACCES' }); };",
    "const blockedArg = (args, n) => args.slice(0, n).find((a) => hit(a));",
    "const wrapSync = (obj, name, n) => { const orig = obj[name]; if (typeof orig !== 'function') return;",
    "  obj[name] = function (...args) { const b = blockedArg(args, n); if (b !== undefined) throw denial(name, b); return orig.apply(this, args); }; };",
    "const wrapCallback = (name, n) => { const orig = fs[name]; if (typeof orig !== 'function') return;",
    "  fs[name] = function (...args) { const b = blockedArg(args, n); if (b === undefined) return orig.apply(this, args);",
    "    const err = denial(name, b); const cb = args.findLast((a) => typeof a === 'function'); if (cb !== undefined) process.nextTick(cb, err); else throw err; }; };",
    "const wrapPromise = (name, n) => { const orig = fs.promises[name]; if (typeof orig !== 'function') return;",
    "  fs.promises[name] = function (...args) { const b = blockedArg(args, n); if (b !== undefined) return Promise.reject(denial('promises.' + name, b)); return orig.apply(this, args); }; };",
    "for (const name of SINGLE) { wrapSync(fs, name + 'Sync', 1); wrapCallback(name, 1); wrapPromise(name, 1); }",
    "for (const name of DOUBLE) { wrapSync(fs, name + 'Sync', 2); wrapCallback(name, 2); wrapPromise(name, 2); }",
    "wrapSync(fs, 'createReadStream', 1); wrapSync(fs, 'createWriteStream', 1);",
    "const sqlite = createRequire(import.meta.url)('node:sqlite');",
    "const OrigDb = sqlite.DatabaseSync;",
    "sqlite.DatabaseSync = class extends OrigDb { constructor(p, ...rest) { if (hit(p)) throw denial('sqlite', p); super(p, ...rest); } };",
    "const portOf = (args) => { let a = args[0]; if (Array.isArray(a)) a = a[0]; if (a !== null && typeof a === 'object') return Number(a.port); return Number(a); };",
    "const listen = net.Server.prototype.listen;",
    "net.Server.prototype.listen = function (...args) { const port = portOf(args); if (!PORTS.has(port)) return listen.apply(this, args);",
    "  note('listen ' + port); const e = Object.assign(new Error('seatbelt denied listen'), { code: 'EACCES' }); process.nextTick(() => this.emit('error', e)); return this; };",
    "const connect = net.Socket.prototype.connect;",
    "net.Socket.prototype.connect = function (...args) { const port = portOf(args); if (!PORTS.has(port)) return connect.apply(this, args);",
    "  note('connect ' + port); const e = Object.assign(new Error('seatbelt denied connect'), { code: 'ECONNREFUSED' }); process.nextTick(() => this.destroy(e)); return this; };",
    "syncBuiltinESMExports();",
    "",
  ].join("\n");
}

/** ESM script for `node --input-type=module -e`: exercises the canary directory and port through the seatbelt. */
export function seatbeltSelfTestSource(canaryDir: string, canaryPort: number): string {
  return [
    'import { writeFileSync } from "node:fs";',
    'import { createServer } from "node:net";',
    `const dir = ${JSON.stringify(canaryDir)};`,
    `const port = ${String(canaryPort)};`,
    "const out = [];",
    "try { writeFileSync(dir + '/w', 'x'); out.push('write-ok'); } catch (e) { out.push('write-' + e.code); }",
    "await new Promise((r) => { const s = createServer(); s.once('error', (e) => { out.push('listen-' + e.code); r(); });",
    "  s.listen(port, '127.0.0.1', () => { out.push('listen-ok'); s.close(() => r()); }); });",
    "try { await fetch('http://127.0.0.1:' + port + '/'); out.push('fetch-ok'); } catch (e) { out.push('fetch-' + (e.cause?.code ?? 'error')); }",
    "process.stdout.write(JSON.stringify(out));",
    "",
  ].join("\n");
}

/** Identity of a process that a reused pid does not share. */
interface ProcessRef {
  readonly pid: number;
  readonly started: string;
}

function errorCode(err: unknown): unknown {
  return err instanceof Error && "code" in err ? err.code : undefined;
}

/** Reads a /proc file; null when the process is gone or belongs to someone else. */
function readProc(pid: number, file: string): string | null {
  try {
    return readFileSync(`/proc/${String(pid)}/${file}`, "utf8");
  } catch (err: unknown) {
    if (["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(String(errorCode(err)))) return null;
    throw err;
  }
}

/** Start time of a process that can still act; null once it has exited (a zombie whose other threads still run has not). */
function linuxStarted(pid: number): string | null {
  const stat = readProc(pid, "stat");
  if (stat === null) return null;
  const fields = stat.slice(stat.lastIndexOf(")") + 1).trim().split(" ");
  if (/^[ZXx]/u.test(fields[0] ?? "") && Number(fields[STAT_THREADS]) <= 1) return null;
  return fields[STAT_START_TICKS] ?? null;
}

function linuxProcesses(root: string): ProcessRef[] {
  const pids = readdirSync("/proc").filter((name) => /^\d+$/u.test(name)).map(Number);
  return pids.flatMap((pid) => {
    if (readProc(pid, "environ")?.includes(root) !== true) return [];
    const started = linuxStarted(pid);
    return started === null ? [] : [{ pid, started }];
  });
}

/** macOS: `-E` appends the environment to the command column. */
function darwinTable(): Array<ProcessRef & { readonly text: string }> {
  const run = spawnSync("ps", ["-axww", "-E", "-o", "pid=,stat=,lstart=,command="], {
    encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" },
  });
  if (run.error !== undefined) throw run.error;
  if (run.status !== 0) throw new Error(`ps failed (status ${String(run.status)}): ${run.stderr.trim()}`);
  return run.stdout.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/u.exec(line);
    if (match === null || (match[2] ?? "").startsWith("Z")) return [];
    return [{ pid: Number(match[1]), started: match[3] ?? "", text: match[4] ?? "" }];
  });
}

/** Live processes started from the sandbox at `root`, plus those of `known` that have not exited yet. */
function liveProcesses(root: string, known: readonly ProcessRef[]): ProcessRef[] {
  const linux = process.platform === "linux";
  const table = linux ? [] : darwinTable();
  const found = linux ? linuxProcesses(root) : table.filter((p) => p.text.includes(root));
  const startedNow = (pid: number): string | null | undefined => linux ? linuxStarted(pid) : table.find((p) => p.pid === pid)?.started;
  const lingering = known.filter((k) => !found.some((f) => f.pid === k.pid) && startedNow(k.pid) === k.started);
  return [...found, ...lingering].filter((p) => p.pid !== process.pid);
}

function kill(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (err: unknown) {
    if (errorCode(err) !== "ESRCH") throw err;
  }
}

/**
 * Kills every process started from the sandbox at `root` and returns once all of them have exited (#1089); throws if one
 * will not. A test only holds the process it spawned itself; when that one is SIGKILLed its children live on as orphans
 * and may still write into the sandbox while it is being deleted. All of them inherit an environment naming the sandbox's
 * unique temp dir, which finds orphans and detached process groups, and never other sandboxes or unrelated processes.
 */
export async function stopSandboxProcesses(root: string): Promise<void> {
  const deadline = Date.now() + EXIT_TIMEOUT_MS;
  let live: ProcessRef[] = [];
  // A process in the middle of exec shows an empty environment for an instant, so one empty look is not proof: ask for two.
  for (let emptyLooks = 0; emptyLooks < 2;) {
    live = liveProcesses(root, live);
    emptyLooks = live.length === 0 ? emptyLooks + 1 : 0;
    if (live.length > 0 && Date.now() > deadline) {
      throw new Error(`processes started from ${root} did not exit after SIGKILL: ${live.map((p) => String(p.pid)).join(", ")}`);
    }
    for (const { pid } of live) kill(pid);
    await delay(POLL_INTERVAL_MS);
  }
}
