// #1776 打回的验收测试（真进程）：--clean 停前台 serve 时不误杀进程号复用者，也不在后端还占着端口时报成功。
// 安全：沙箱同 real-verify.acceptance.e2e.test.ts；只按进程号停本测试自己起的进程。
import { spawn, spawnSync } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, connect } from "node:net";
import { delimiter, dirname, join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { deriveIsolatedPort } from "@orca-board/host-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { createSandbox, exists, freePort, runEntry, type RunResult, type Sandbox } from "./real-verify.acceptance.e2e-helper.ts";

const ENTRY = resolve(import.meta.dirname, "real-verify.ts");
const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const READY = { timeout: 10_000, interval: 50 };
/** 进程启动时间（`ps lstart`）只精确到秒，隔开两秒才分得清先后两个进程。 */
const START_TIME_GAP_MS = 2_000;
const MetaSchema = z.object({ server: z.number().int().positive(), cli: z.number().int().positive(), port: z.number().int().positive() });
const ServerPidSchema = z.object({ serverPid: z.number().int().positive() });
const RecordPidsSchema = z.object({ cliPid: z.number().int().positive() });

const ownPids: number[] = [];
const cleanups: Array<() => Promise<void>> = [];

function kill(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (err: unknown) {
    if (!(err instanceof Error && "code" in err && err.code === "ESRCH")) throw err;
  }
}

afterEach(async () => {
  const pids = ownPids.splice(0).reverse();
  for (const pid of pids) kill(pid);
  // 入口被强停时可能正在写记录，等它真退了再删目录，不然偶尔 ENOTEMPTY。
  await vi.waitFor(() => { expect(pids.filter(running)).toEqual([]); }, READY);
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function sandbox(): Promise<Sandbox> {
  const sb = await createSandbox();
  cleanups.push(sb.cleanup);
  return sb;
}

function running(pid: number): boolean {
  const ps = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
  return ps.status === 0 && !ps.stdout.trim().startsWith("Z");
}

function listening(port: number): Promise<boolean> {
  return new Promise((done) => {
    const probe = connect({ host: "127.0.0.1", port }, () => { probe.destroy(); done(true); });
    probe.once("error", () => { done(false); });
  });
}

interface Foreground {
  readonly entry: number;
  readonly cli: number;
  readonly server: number;
  readonly port: number;
  readonly recordFile: string;
}

/** 起一个真的前台 serve（入口、CLI、后端三层进程），后端是替身；`ignoreTerm` 时后端不理 SIGTERM。 */
async function serve(sb: Sandbox, name: string, opts: { readonly ignoreTerm?: boolean; readonly port?: number; readonly env?: Readonly<Record<string, string>> } = {}): Promise<Foreground> {
  const script = join(sb.root, `${name}-server.mjs`);
  const metaFile = join(sb.root, `${name}-server.json`);
  await writeFile(script, `import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
if (${String(opts.ignoreTerm === true)}) process.on("SIGTERM", () => {});
const server = createServer((_req, res) => res.end("{}"));
server.listen(Number(process.env.ORCA_PORT), "127.0.0.1", () => {
  writeFileSync(${JSON.stringify(metaFile)}, JSON.stringify({ server: process.pid, cli: process.ppid, port: server.address().port }));
});
setTimeout(() => process.exit(0), 90_000);
`, "utf8");
  const portArgs = opts.port === undefined ? [] : ["--port", String(opts.port)];
  const child = spawn(process.execPath, [ENTRY, "--instance", name, "serve", ...portArgs], {
    cwd: REPO_ROOT, env: { ...sb.env, ...opts.env, ORCA_SERVER_ENTRY: script }, stdio: "ignore",
  });
  const entry = child.pid ?? 0;
  expect(entry).toBeGreaterThan(0);
  ownPids.push(entry);
  const meta = await vi.waitFor(async () => parseJson(await readFile(metaFile, "utf8"), MetaSchema), READY);
  ownPids.push(meta.cli, meta.server);
  const recordFile = join(sb.verifyRoot, name, "instance.json");
  await vi.waitFor(async () => {
    expect(parseJson(await readFile(recordFile, "utf8"), RecordPidsSchema).cliPid).toBe(meta.cli);
  }, READY);
  return { entry, ...meta, recordFile };
}

const clean = (sb: Sandbox, name: string, env: Readonly<Record<string, string>> = {}): Promise<RunResult> =>
  runEntry(sb, ["--instance", name, "--clean"], env);

async function liveness(fg: Foreground): Promise<Record<string, boolean>> {
  return { entry: running(fg.entry), cli: running(fg.cli), server: running(fg.server), port: await listening(fg.port) };
}
const ALL_ALIVE = { entry: true, cli: true, server: true, port: true };

/** 不管什么情形都该成立：报成功就真停干净了；没停干净就非 0、说明原因、目录还在。返回不成立的地方，空的就是都成立。 */
async function dishonestParts(run: RunResult, fg: Foreground): Promise<string[]> {
  const stillUp = running(fg.server) || (await listening(fg.port));
  const dirKept = await exists(dirname(fg.recordFile));
  const wrong: string[] = [];
  if (stillUp && run.code === 0) wrong.push("后端还在，却报成功");
  if (stillUp && !dirKept) wrong.push("后端还在，目录却删了");
  if (!stillUp && run.code !== 0) wrong.push(`已经停干净，却报失败：${run.stderr}`);
  if (run.code !== 0 && !/pid|port|record/iu.test(run.stderr)) wrong.push(`失败却没说原因：${run.stderr}`);
  return wrong;
}

it("#1776 2 记录里的进程号被兄弟实例的 serve 复用时，--clean 不停兄弟实例", async () => {
  const sb = await sandbox();
  const old = await serve(sb, "old");
  const oldRecord = await readFile(old.recordFile, "utf8");
  for (const pid of [old.entry, old.cli, old.server]) kill(pid);
  const diedAt = Date.now();
  await vi.waitFor(() => { expect(Date.now() - diedAt).toBeGreaterThan(START_TIME_GAP_MS); }, READY);

  const sibling = await serve(sb, "sibling");
  const reused = new Map([[old.entry, sibling.entry], [old.cli, sibling.cli], [old.server, sibling.server]]);
  // 兄弟实例起的时候会顺手扫掉死了的 old，这里把目录和记录摆回去。
  await mkdir(dirname(old.recordFile), { recursive: true });
  await writeFile(old.recordFile, oldRecord.replaceAll(/\b\d+\b/gu, (n) => String(reused.get(Number(n)) ?? n)), "utf8");

  const run = await clean(sb, "old");
  expect(await liveness(sibling), `${run.stdout}\n${run.stderr}`).toEqual(ALL_ALIVE);
});

it("#1776 2 目录里放的是别的实例的记录时，--clean 不停那个实例", async () => {
  const sb = await sandbox();
  const sibling = await serve(sb, "sibling");
  const copied = join(sb.verifyRoot, "copied");
  await mkdir(copied, { recursive: true });
  await writeFile(join(copied, "instance.json"), await readFile(sibling.recordFile, "utf8"), "utf8");
  const run = await clean(sb, "copied");
  expect(await liveness(sibling), `${run.stdout}\n${run.stderr}`).toEqual(ALL_ALIVE);
});

it("#1776 3 后端不理 SIGTERM 时，--clean 连跑两次都不在端口还占着时报成功", async () => {
  const sb = await sandbox();
  const fg = await serve(sb, "stubborn", { ignoreTerm: true });
  expect(await dishonestParts(await clean(sb, "stubborn"), fg)).toEqual([]);
  expect(await dishonestParts(await clean(sb, "stubborn"), fg)).toEqual([]);
});

it("#1776 3 前台 serve 带 --port 且后端不理 SIGTERM 时，--clean 查的是真在用的端口", async () => {
  const sb = await sandbox();
  const fg = await serve(sb, "custom-port", { ignoreTerm: true, port: await freePort() });
  expect(await dishonestParts(await clean(sb, "custom-port"), fg)).toEqual([]);
});

it("#1776 1 前台 serve 带 --port、默认端口被不相干的程序占着时，--clean 一次就成", async () => {
  const sb = await sandbox();
  const unrelated = createServer((socket) => { socket.destroy(); });
  await new Promise<void>((done, fail) => {
    unrelated.once("error", fail);
    unrelated.listen(deriveIsolatedPort(join(sb.verifyRoot, "busy-port")), "127.0.0.1", done);
  });
  cleanups.push(() => new Promise<void>((done) => { unrelated.close(() => { done(); }); }));
  const fg = await serve(sb, "busy-port", { port: await freePort() });
  const run = await clean(sb, "busy-port");
  expect(run.code, `${run.stdout}\n${run.stderr}`).toBe(0);
  expect(await liveness(fg)).toEqual({ entry: false, cli: false, server: false, port: false });
});

it("#1776 3 实例记录读不懂、前台 serve 还在跑时，--clean 不静静报成功", async () => {
  const sb = await sandbox();
  const fg = await serve(sb, "broken-record");
  await writeFile(fg.recordFile, "{ broken", "utf8");
  expect(await dishonestParts(await clean(sb, "broken-record"), fg)).toEqual([]);
});

/** 让 `ps` 一律读不出东西的环境。 */
async function brokenPs(sb: Sandbox): Promise<Readonly<Record<string, string>>> {
  const bin = join(sb.root, "broken-ps");
  await mkdir(bin);
  await writeFile(join(bin, "ps"), "#!/bin/sh\nexit 1\n", "utf8");
  await chmod(join(bin, "ps"), 0o755);
  return { PATH: `${bin}${delimiter}${sb.env["PATH"] ?? ""}` };
}

it("#1776 3 ps 读不出命令行时，--clean 不停认不清的进程、非 0 退出并留下目录", async () => {
  const sb = await sandbox();
  const fg = await serve(sb, "no-ps");
  const run = await clean(sb, "no-ps", await brokenPs(sb));
  expect(await liveness(fg), `${run.stdout}\n${run.stderr}`).toEqual(ALL_ALIVE);
  expect(await dishonestParts(run, fg)).toEqual([]);
});

const ALL_GONE = { entry: false, cli: false, server: false, port: false };

/** 等实例记录里写上后端的进程号（入口起来以后才补上）。 */
async function serverRecorded(fg: Foreground): Promise<void> {
  await vi.waitFor(async () => {
    expect(parseJson(await readFile(fg.recordFile, "utf8"), ServerPidSchema).serverPid).toBe(fg.server);
  }, READY);
}

/** 这次改动以前写下的记录：没有端口、启动时间和后端进程号。 */
function oldFormatRecord(sb: Sandbox, name: string, pid: number, cliPid: number): string {
  const dir = join(sb.verifyRoot, name);
  const at = "2026-12-01T00:00:00.000Z";
  return JSON.stringify({
    instanceName: name, hcSession: `orca-verify-${name}`, pid, cliPid, cwd: REPO_ROOT, ownedRuntimeDir: null,
    xdgStateHome: join(dir, "hc-state"), xdgRuntimeDir: join(dir, "run"), startedAt: at, updatedAt: at,
  });
}

it("#1776 1、2 换了语言和时区，起兄弟实例不删还活着的实例，--clean 也照样收得掉它", async () => {
  const sb = await sandbox();
  const west = { LC_ALL: "en_US.UTF-8", TZ: "America/Los_Angeles" };
  const east = { LC_ALL: "zh_CN.UTF-8", TZ: "Asia/Shanghai" };
  const fg = await serve(sb, "moved", { env: west });
  await serverRecorded(fg);
  await serve(sb, "neighbour", { env: east });
  expect({ ...(await liveness(fg)), record: await exists(fg.recordFile) }).toEqual({ ...ALL_ALIVE, record: true });
  const run = await clean(sb, "moved", east);
  expect(run.code, `${run.stdout}\n${run.stderr}`).toBe(0);
  expect(await liveness(fg)).toEqual(ALL_GONE);
});

it("#1776 2 旧格式记录里的 CLI 进程号被别的检出的 CLI 复用时，--clean 和起新实例时的清扫都不停它", async () => {
  const sb = await sandbox();
  const otherDir = join(sb.root, "other-checkout", "apps", "cli", "src");
  await mkdir(otherDir, { recursive: true });
  await writeFile(join(otherDir, "bin.ts"), "setTimeout(() => process.exit(0), 90_000);\n", "utf8");
  const other = spawn(process.execPath, [join(otherDir, "bin.ts"), "serve"], { stdio: "ignore" }).pid ?? 0;
  expect(other).toBeGreaterThan(0);
  ownPids.push(other);
  const gone = spawnSync(process.execPath, ["-e", "0"]).pid;
  const recordFile = join(sb.verifyRoot, "before", "instance.json");
  await mkdir(dirname(recordFile), { recursive: true });
  await writeFile(recordFile, oldFormatRecord(sb, "before", gone, other), "utf8");
  await clean(sb, "before");
  const afterClean = running(other);
  await mkdir(dirname(recordFile), { recursive: true });
  await writeFile(recordFile, oldFormatRecord(sb, "before", gone, other), "utf8");
  await serve(sb, "newcomer");
  expect({ afterClean, afterSweep: running(other) }).toEqual({ afterClean: true, afterSweep: true });
});

it("#1776 3 旧格式记录、后端不理 SIGTERM 时，--clean 不在端口还占着时报成功", async () => {
  const sb = await sandbox();
  const fg = await serve(sb, "old-format", { ignoreTerm: true });
  await serverRecorded(fg);
  await writeFile(fg.recordFile, oldFormatRecord(sb, "old-format", fg.entry, fg.cli), "utf8");
  expect(await dishonestParts(await clean(sb, "old-format"), fg)).toEqual([]);
});

it("#1776 1 后端不理 SIGTERM 时，--clean 一次就收掉三层进程", async () => {
  const sb = await sandbox();
  const fg = await serve(sb, "one-shot", { ignoreTerm: true });
  await serverRecorded(fg);
  const run = await clean(sb, "one-shot");
  expect(run.code, `${run.stdout}\n${run.stderr}`).toBe(0);
  expect(await liveness(fg)).toEqual(ALL_GONE);
});

it("#1776 3 记录里没有后端进程号、端口还占着时，--clean 非 0 退出并留下目录", async () => {
  const sb = await sandbox();
  const fg = await serve(sb, "no-server-pid", { ignoreTerm: true });
  await serverRecorded(fg);
  const record = await readFile(fg.recordFile, "utf8");
  await writeFile(fg.recordFile, record.replace(/"serverPid": \d+/u, '"serverPid": null'), "utf8");
  for (const pid of [fg.entry, fg.cli]) kill(pid);
  expect(await dishonestParts(await clean(sb, "no-server-pid"), fg)).toEqual([]);
});

it("#1776 3 入口已经退出、后端还占着端口时，--clean 不当成没有记录而报成功", async () => {
  const sb = await sandbox();
  const fg = await serve(sb, "orphan", { ignoreTerm: true });
  await serverRecorded(fg);
  kill(fg.cli);
  await vi.waitFor(() => { expect(running(fg.entry)).toBe(false); }, READY);
  expect(await dishonestParts(await clean(sb, "orphan"), fg)).toEqual([]);
});

/** 同名再起一次前台 serve，等它自己退出；它的后端听上端口就退，听不上也退。 */
async function serveAgain(sb: Sandbox, name: string): Promise<void> {
  const script = join(sb.root, "again-server.mjs");
  await writeFile(script, `import { createServer } from "node:http";
createServer().listen(Number(process.env.ORCA_PORT), "127.0.0.1", () => process.exit(0));
`, "utf8");
  await runEntry(sb, ["--instance", name, "serve"], { ORCA_SERVER_ENTRY: script });
}

it.each([
  { name: "entry-killed", ignoreTerm: false, victim: "entry" as const },
  { name: "cli-killed", ignoreTerm: true, victim: "cli" as const },
])("#1776 1、3 入口没了、后端还在（$name），同名再起过一次以后，--clean 照样收得掉原来的后端", async ({ name, ignoreTerm, victim }) => {
  const sb = await sandbox();
  const fg = await serve(sb, name, { ignoreTerm });
  await serverRecorded(fg);
  kill(fg[victim]);
  await vi.waitFor(() => { expect(running(fg.entry)).toBe(false); }, READY);
  await serveAgain(sb, name);
  const run = await clean(sb, name);
  expect(await dishonestParts(run, fg)).toEqual([]);
  expect(await liveness(fg), `${run.stdout}\n${run.stderr}`).toEqual(ALL_GONE);
});

it("#1776 3 旧格式记录、入口没了而后端还在，同名再起过一次以后，--clean 不假报成功", async () => {
  const sb = await sandbox();
  const fg = await serve(sb, "old-orphan");
  await serverRecorded(fg);
  kill(fg.entry);
  await writeFile(fg.recordFile, oldFormatRecord(sb, "old-orphan", fg.entry, fg.cli), "utf8");
  await serveAgain(sb, "old-orphan");
  expect(await dishonestParts(await clean(sb, "old-orphan"), fg)).toEqual([]);
});

it("#1776 2 旧格式记录的实例还活着时，同名再起不盖掉它的记录", async () => {
  const sb = await sandbox();
  const fg = await serve(sb, "old-live");
  await serverRecorded(fg);
  const record = oldFormatRecord(sb, "old-live", fg.entry, fg.cli);
  await writeFile(fg.recordFile, record, "utf8");
  await serveAgain(sb, "old-live");
  expect(await readFile(fg.recordFile, "utf8")).toBe(record);
  expect(await liveness(fg)).toEqual(ALL_ALIVE);
});

it("#1776 3 记录里没有后端进程号、端口还占着时，起兄弟实例的清扫不删它的目录", async () => {
  const sb = await sandbox();
  const fg = await serve(sb, "swept", { ignoreTerm: true });
  await serverRecorded(fg);
  const record = await readFile(fg.recordFile, "utf8");
  for (const pid of [fg.entry, fg.cli]) kill(pid);
  await writeFile(fg.recordFile, record.replace(/"serverPid": \d+/u, '"serverPid": null'), "utf8");
  await serve(sb, "neighbour");
  expect({ server: running(fg.server), record: await exists(fg.recordFile) }).toEqual({ server: true, record: true });
});

it("#1776 1 记录里还没写上后端进程号、后端不理 SIGTERM 时，--clean 一次就收掉三层进程", async () => {
  const sb = await sandbox();
  const fg = await serve(sb, "not-yet", { ignoreTerm: true });
  await serverRecorded(fg);
  const record = await readFile(fg.recordFile, "utf8");
  await writeFile(fg.recordFile, record.replace(/"serverPid": \d+/u, '"serverPid": null'), "utf8");
  const run = await clean(sb, "not-yet");
  expect(run.code, `${run.stdout}\n${run.stderr}`).toBe(0);
  expect(await liveness(fg)).toEqual(ALL_GONE);
});

it("#1776 3 后端进程号一直没记上、CLI 先没了而后端还占着端口时，--clean 不当成没有记录而报成功", async () => {
  const sb = await sandbox();
  const fg = await serve(sb, "never-found", { ignoreTerm: true, env: await brokenPs(sb) });
  kill(fg.cli);
  await vi.waitFor(() => { expect(running(fg.entry)).toBe(false); }, READY);
  expect(await dishonestParts(await clean(sb, "never-found"), fg)).toEqual([]);
});

it("#1776 1 入口没了、后端号没记上而 CLI 还在，起过兄弟实例以后，--clean 照样收得掉后端", async () => {
  const sb = await sandbox();
  const fg = await serve(sb, "half-swept", { ignoreTerm: true });
  await serverRecorded(fg);
  const record = await readFile(fg.recordFile, "utf8");
  kill(fg.entry);
  await writeFile(fg.recordFile, record.replace(/"serverPid": \d+/u, '"serverPid": null'), "utf8");
  await runEntry(sb, ["--instance", "neighbour", "--version"]);
  const run = await clean(sb, "half-swept");
  expect(await liveness(fg), `${run.stdout}\n${run.stderr}`).toEqual(ALL_GONE);
  expect(await dishonestParts(run, fg)).toEqual([]);
});
