import { spawn, spawnSync } from "node:child_process";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { deriveRealVerifyHcSession, deriveRealVerifyRuntimeDir } from "@orca-board/host-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { exists } from "./real-verify.acceptance.e2e-helper.ts";
import { createHcSandbox, hcCalls, untouched, type HcSandbox } from "./real-verify.hc-session.acceptance.e2e-helper.ts";

const REPO = resolve(import.meta.dirname, "..", "..", "..");
const ENTRY = join(import.meta.dirname, "real-verify.ts");
const WAIT = { timeout: 6_000, interval: 50 };
const INSTANCES = ["solo", "alpha", "bravo", "delta", "gamma", "default"];
const PidRecordSchema = z.object({ session: z.string().nullable(), pid: z.number() });
const ALIVE_RE = /\b(?:alive|running|live|up|yes|true)\b|活着|存活|运行中|在跑/iu;
const DEAD_RE = /\b(?:dead|stale|gone|exited|stopped|down|no|false|missing)\b|已死|不在|已退出|已停|没了|死/iu;
const STRONG_DEAD_RE = /\b(?:dead|gone|exited)\b|已死|已退出|没了/iu;
const IDLE_RE = /\d+(?:\.\d+)?\s*(?:ms|s|secs?|seconds?|m|mins?|minutes?|h|hours?|d|days?)(?![a-z])|\d+\s*(?:秒|分|小时|天)|\d{4}-\d\d-\d\d[T ]\d\d:\d\d/iu;

interface Run { readonly pid: number; output: string; exit: { readonly code: number | null } | undefined }
interface Instance {
  readonly name: string; readonly dir: string; readonly session: string; readonly runtimeDir: string;
  readonly run: Run; readonly board: number; readonly daemon: number;
}

const groups: number[] = [];
const sandboxes: HcSandbox[] = [];
const isErrno = (err: unknown, code: string): boolean => err instanceof Error && "code" in err && err.code === code;
const daemonsLog = (h: HcSandbox): string => join(h.sb.root, "daemons.log");
const boardsLog = (h: HcSandbox): string => join(h.sb.root, "boards.log");

function killQuietly(pid: number): void {
  try { process.kill(pid, "SIGKILL"); } catch (err: unknown) { if (!isErrno(err, "ESRCH")) throw err; }
}
afterEach(async () => {
  for (const pgid of groups.splice(0)) killQuietly(-pgid);
  for (const h of sandboxes.splice(0)) {
    for (const file of [daemonsLog(h), boardsLog(h)]) for (const rec of await pidRecords(file)) killQuietly(rec.pid);
    const runtimeDirs = INSTANCES.map((name) => deriveRealVerifyRuntimeDir(join(h.sb.verifyRoot, name)));
    for (const rt of runtimeDirs.filter((dir) => dir.startsWith("/tmp/ov-"))) await rm(rt, { recursive: true, force: true });
    await h.sb.cleanup();
  }
});

function fakeHcSource(h: HcSandbox, daemon: string): string {
  const keys = ["HC_SESSION", "HC_SOCKET", "HC_TERMINAL_SOCKET", "XDG_STATE_HOME", "XDG_RUNTIME_DIR"];
  return `#!${process.execPath}
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const CFG = ${JSON.stringify({ log: h.hcLog, daemons: daemonsLog(h), daemon, keys, rt: join(h.sb.root, "run") })};
const args = process.argv.slice(2), env = process.env;
appendFileSync(CFG.log, JSON.stringify({ args, ...Object.fromEntries(CFG.keys.map((k) => [k, env[k] ?? null])) }) + "\\n");
const session = env.HC_SESSION || "default";
const sock = join(env.XDG_RUNTIME_DIR || CFG.rt, "herdr-core", session + ".sock");
const pidOf = () => { try { return Number(readFileSync(sock, "utf8")) || 0; } catch { return 0; } };
const alive = (pid) => { try { return pid > 0 && process.kill(pid, 0); } catch { return false; } };
if (args[0] === "server" && args[1] === "stop") {
  const pid = pidOf(), gate = new Int32Array(new SharedArrayBuffer(4));
  if (alive(pid)) process.kill(pid, "SIGTERM");
  for (let i = 0; i < 100 && alive(pid); i += 1) Atomics.wait(gate, 0, 0, 20);
  rmSync(sock, { force: true });
  process.stdout.write(JSON.stringify({ stopped: pid > 0 }) + "\\n");
} else if (args[0] !== "server" && !(args[0] ?? "-").startsWith("-")) {
  if (!alive(pidOf())) {
    for (const dir of [dirname(sock), join(env.XDG_STATE_HOME || join(CFG.rt, "state"), "herdr-core", session)]) mkdirSync(dir, { recursive: true });
    const d = spawn(process.execPath, [CFG.daemon, session], { detached: true, stdio: "ignore", env });
    writeFileSync(sock, String(d.pid));
    appendFileSync(CFG.daemons, JSON.stringify({ session, pid: d.pid }) + "\\n");
    d.unref();
  }
  process.stdout.write('{"terminals":[]}\\n');
} else process.stdout.write("{}\\n");
`;
}

function boardSource(h: HcSandbox): string {
  return `import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
const hc = spawnSync(process.env.ORCA_HC_BIN || "hc", ["terminal", "list"], { stdio: "ignore" });
appendFileSync(${JSON.stringify(boardsLog(h))}, JSON.stringify({ session: process.env.HC_SESSION ?? null, pid: process.pid, hc: hc.status }) + "\\n");
createServer((_q, res) => { res.end("{}"); }).on("error", () => {}).listen(Number(process.env.ORCA_PORT), "127.0.0.1");
setInterval(() => { if (existsSync(${JSON.stringify(join(h.sb.root, "release"))})) process.exit(0); }, 50);
setTimeout(() => process.exit(0), 60_000);
`;
}

async function sandbox(): Promise<HcSandbox> {
  const h = await createHcSandbox();
  sandboxes.push(h);
  const files = { "fake-herdr-daemon.mjs": "setTimeout(() => process.exit(0), 60_000);\n", "board.mjs": boardSource(h) };
  for (const [name, text] of Object.entries(files)) await writeFile(join(h.sb.root, name), text, "utf8");
  await writeFile(h.fakeHc, fakeHcSource(h, join(h.sb.root, "fake-herdr-daemon.mjs")), "utf8");
  return h;
}

async function pidRecords(file: string): Promise<Array<z.infer<typeof PidRecordSchema>>> {
  const text = await readFile(file, "utf8").catch((err: unknown) => { if (isErrno(err, "ENOENT")) return ""; throw err; });
  return text.split("\n").filter((line) => line !== "").map((line) => parseJson(line, PidRecordSchema));
}

const pidsOf = async (file: string, session: string): Promise<number[]> => (await pidRecords(file)).filter((rec) => rec.session === session).map((rec) => rec.pid);

function alive(pid: number): boolean {
  try { process.kill(pid, 0); } catch (err: unknown) { return !isErrno(err, "ESRCH"); }
  const ps = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
  return ps.error !== undefined || !ps.stdout.trim().startsWith("Z");
}

function track(cmd: string, args: readonly string[], env: Readonly<Record<string, string>>, cwd = REPO): Run {
  const child = spawn(cmd, [...args], { cwd, env: { ...env }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  const run: Run = { pid: child.pid ?? -1, output: "", exit: undefined };
  if (child.pid !== undefined) groups.push(child.pid);
  const onData = (chunk: Buffer): void => { run.output += chunk.toString("utf8"); };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  child.once("exit", (code) => { run.exit = { code }; });
  return run;
}

function startEntry(h: HcSandbox, args: readonly string[], cwd = REPO): Run {
  const env = { ...h.sb.env, ORCA_SERVER_ENTRY: join(h.sb.root, "board.mjs") };
  return track("env", ["-u", "XDG_RUNTIME_DIR", process.execPath, ENTRY, ...args], env, cwd);
}

async function waitExit(run: Run, timeout = 8_000): Promise<Run> {
  await vi.waitFor(() => { expect(run.exit, `进程没退出：\n${run.output}`).toBeDefined(); }, { timeout, interval: 50 });
  return run;
}

async function serveInstance(h: HcSandbox, name: string, cwd = REPO): Promise<Instance> {
  const dir = join(h.sb.verifyRoot, name);
  const session = deriveRealVerifyHcSession(dir);
  const run = startEntry(h, ["--instance", name, "serve"], cwd);
  const up = async (): Promise<number[][]> => [await pidsOf(boardsLog(h), session), await pidsOf(daemonsLog(h), session)];
  await vi.waitFor(async () => {
    expect((await up()).map((pids) => pids.length), `${name} 的替身看板或会话服务没起来：\n${run.output}`).toEqual([1, 1]);
  }, WAIT);
  const [[boardPid = -1] = [], [daemonPid = -1] = []] = await up();
  return { name, dir, session, runtimeDir: deriveRealVerifyRuntimeDir(dir), run, board: boardPid, daemon: daemonPid };
}

interface Leftovers { board: number[]; daemon: number[]; stopped: boolean; dir: boolean; runtimeDir: boolean }

async function leftovers(h: HcSandbox, inst: Instance): Promise<Leftovers> {
  const stopped = (await hcCalls(h)).some((c) => c.args[0] === "server" && c.args[1] === "stop" && c.HC_SESSION === inst.session);
  const [board, daemon] = [(await pidsOf(boardsLog(h), inst.session)).filter(alive), (await pidsOf(daemonsLog(h), inst.session)).filter(alive)];
  return { board, daemon, stopped, dir: await exists(inst.dir), runtimeDir: await exists(inst.runtimeDir) };
}

const GONE: Leftovers = { board: [], daemon: [], stopped: true, dir: false, runtimeDir: false };

async function expectSiblingUntouched(h: HcSandbox, sib: Instance): Promise<void> {
  expect({ ...(await leftovers(h, sib)), running: sib.run.exit === undefined }, `兄弟实例 ${sib.name} 被动了：\n${sib.run.output}`)
    .toEqual({ board: [sib.board], daemon: [sib.daemon], stopped: false, dir: true, runtimeDir: true, running: true });
}

async function findRecord(dir: string, needles: readonly string[]): Promise<string | null> {
  if (!(await exists(dir))) return null;
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const rel = join(entry.parentPath, entry.name).slice(dir.length + 1);
    if (!entry.isFile() || /^(?:hc-state|board-dist|\.vite-cache)\//u.test(rel)) continue;
    const text = await readFile(join(dir, rel), "utf8");
    if (needles.every((needle) => text.includes(needle))) return rel;
  }
  return null;
}

const ENDINGS = [{ how: "正常退出（看板自己退出、退出码 0）", signal: null }, ...(["SIGINT", "SIGTERM", "SIGHUP"] as const).map((signal) => ({ how: `收到 ${signal}`, signal }))];

it.each(ENDINGS)("#1102 要做1 verify:real serve 起的实例$how：跑着时实例目录里记着实例名、会话名、自己的进程号；退出后看板进程和会话服务都停掉了", async ({ signal }) => {
  const h = await sandbox();
  const solo = await serveInstance(h, "solo");
  const needles = [solo.name, solo.session, String(solo.run.pid)];
  await vi.waitFor(async () => {
    expect(await findRecord(solo.dir, needles), `实例目录 ${solo.dir} 里没有同时写着 ${needles.join(" / ")} 的记录`).not.toBeNull();
  }, WAIT);
  if (signal === null) await writeFile(join(h.sb.root, "release"), "", "utf8");
  else process.kill(solo.run.pid, signal);
  await waitExit(solo.run);
  await vi.waitFor(async () => {
    const { board: boards, daemon, stopped } = await leftovers(h, solo);
    expect({ board: boards, daemon, stopped }, solo.run.output).toEqual({ board: [], daemon: [], stopped: true });
  }, WAIT);
  expect(await untouched(h)).toEqual({ seatbelt: [], realHerdrCore: [] });
});

const FAULTS = [{ label: "验收1 埋错：只 kill -9 最上面的 verify:real 进程", fault: "kill" }, { label: "要做1 起它的进程还在、但工作目录已经删了", fault: "cwd" }] as const;

it.each(FAULTS)("#1102 $label，再跑一次 verify:real（--instance gamma --version）：那个实例的会话服务、看板进程、实例目录和运行目录都没了；还活着的兄弟实例不受影响", async ({ fault }) => {
  const h = await sandbox();
  const worktree = join(h.sb.root, "wt-alpha");
  await mkdir(worktree);
  const [alpha, bravo] = await Promise.all([serveInstance(h, "alpha", worktree), serveInstance(h, "bravo")]);
  if (fault === "kill") process.kill(alpha.run.pid, "SIGKILL");
  await (fault === "kill" ? waitExit(alpha.run) : rm(worktree, { recursive: true, force: true }));
  const before = await leftovers(h, alpha);
  expect(before.dir || before.daemon.length === 1, `埋错之后应留下东西等下次清：${JSON.stringify(before)}`).toBe(true);
  const gamma = await waitExit(startEntry(h, ["--instance", "gamma", "--version"]));
  await vi.waitFor(async () => { expect(await leftovers(h, alpha), gamma.output).toEqual(GONE); }, WAIT);
  await expectSiblingUntouched(h, bravo);
  expect(await untouched(h)).toEqual({ seatbelt: [], realHerdrCore: [] });
});

function listLine(output: string, inst: Instance): string {
  const line = output.split("\n").find((l) => l.includes(inst.name) && l.includes(inst.session)) ?? "";
  return line.replaceAll(inst.session, " ").replaceAll(inst.name, " ").replace(/\S*\/\S*/gu, " ");
}

it("#1102 要做3 verify:real --list 只读：退出码 0，列出每个实例的会话、存活（活着的和整组 kill -9 掉的分得清）、多久没动了；不停会话、不删目录", async () => {
  const h = await sandbox();
  const [alpha, bravo] = await Promise.all([serveInstance(h, "alpha"), serveInstance(h, "bravo")]);
  process.kill(-alpha.run.pid, "SIGKILL");
  await waitExit(alpha.run);
  await vi.waitFor(() => { expect(alive(alpha.board)).toBe(false); }, WAIT);
  const list = await waitExit(startEntry(h, ["--list"]));
  const [dead, live] = [listLine(list.output, alpha), listLine(list.output, bravo)];
  expect({
    code: list.exit?.code,
    dead: { listed: dead !== "", saysDead: DEAD_RE.test(dead), idle: IDLE_RE.test(dead) },
    live: { listed: live !== "", saysAlive: ALIVE_RE.test(live) && !STRONG_DEAD_RE.test(live), idle: IDLE_RE.test(live) },
  }, list.output).toEqual({ code: 0, dead: { listed: true, saysDead: true, idle: true }, live: { listed: true, saysAlive: true, idle: true } });
  expect(await leftovers(h, alpha), list.output).toEqual({ board: [], daemon: [alpha.daemon], stopped: false, dir: true, runtimeDir: true });
  await expectSiblingUntouched(h, bravo);
});

function childConfig(ws: string): string {
  const q = JSON.stringify;
  return `import { resolve } from "node:path";
import base from ${q(join(REPO, "vitest.config.ts"))};
const abs = (v) => [v].flat().map((p) => resolve(${q(REPO)}, p));
const fix = (t) => ({ ...t, ...(t.globalSetup ? { globalSetup: abs(t.globalSetup) } : {}), ...(t.setupFiles ? { setupFiles: abs(t.setupFiles) } : {}) });
export default { ...base, root: ${q(ws)}, cacheDir: ${q(join(ws, ".vite"))}, test: { ...fix(base.test), dir: ${q(ws)},
  coverage: { enabled: false }, projects: base.test.projects.map((p) => ({ ...p, test: fix(p.test) })) } };
`;
}

function childProbe(sessions: readonly string[]): string {
  const grandchild = "require('node:child_process').spawnSync(process.env.ORCA_HC_BIN, ['terminal', 'list'], { stdio: 'ignore' })";
  return `import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
const [direct, nested] = ${JSON.stringify(sessions)};
it("starts isolated terminal sessions and leaves them running", () => {
  const viaTest = spawnSync(process.env.ORCA_HC_BIN ?? "hc", ["terminal", "list"], { env: { ...process.env, HC_SESSION: direct } });
  const viaChild = spawnSync(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { env: { ...process.env, HC_SESSION: nested } });
  expect([viaTest.status, viaChild.status]).toEqual([0, 0]);
});
`;
}

it("#1102 验收2 子 vitest 里的测试直接、经子进程各起一个隔离终端会话、自己不停：子 vitest 正常跑完后，这两个会话的服务都没了", async () => {
  const h = await sandbox();
  const ws = join(h.sb.root, "child");
  const token = "sx1102-probe";
  const sessions = [`${token}-direct-${String(process.pid)}`, `${token}-nested-${String(process.pid)}`];
  await mkdir(join(ws, "tools"), { recursive: true });
  await writeFile(join(dirname(h.fakeHc), "systemctl"), "#!/bin/sh\necho 'Failed to connect to bus' >&2\nexit 1\n", "utf8");
  await writeFile(join(ws, "vitest.config.mjs"), childConfig(ws), "utf8");
  await writeFile(join(ws, "tools", `${token}.test.ts`), childProbe(sessions), "utf8");
  const vitest = [join(REPO, "node_modules", "vitest", "vitest.mjs"), "run", "--config", join(ws, "vitest.config.mjs"), "--root", ws, "--project", "unit", token];
  const run = await waitExit(track(process.execPath, vitest, { ...h.sb.env, TMPDIR: tmpdir(), NO_COLOR: "1" }, ws), 14_000);
  const started = await Promise.all(sessions.map(async (s) => (await pidsOf(daemonsLog(h), s)).length));
  expect({ code: run.exit?.code, started }, run.output).toEqual({ code: 0, started: [1, 1] });
  await vi.waitFor(async () => {
    const live = await Promise.all(sessions.map(async (s) => [s, (await pidsOf(daemonsLog(h), s)).filter(alive)] as const));
    expect(Object.fromEntries(live), `子 vitest 跑完后还活着的会话服务：\n${run.output}`).toEqual(Object.fromEntries(sessions.map((s) => [s, []])));
  }, WAIT);
  expect(await untouched(h)).toEqual({ seatbelt: [], realHerdrCore: [] });
});
