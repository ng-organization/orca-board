// #215 验收测试（真进程）：--clean（3）。卸掉这份装的服务、删掉这份目录，只删 orca-board-verify/ 下面的东西；
// 名字不合规或者想删 orca-board-verify/ 以外的东西，拒绝。
// #1776 验收测试（真进程）：前台 serve 跑着时执行同名实例 --clean，进程退出、端口释放、--list 移除，
// 同名实例能直接再起；记录里的进程号被无关进程占用时不误杀；清不掉时非 0 退出并说明原因；兄弟实例不受影响。
// 安全：沙箱同 real-verify.acceptance.e2e.test.ts（临时 HOME/XDG、假服务管理器、连不上真的服务管理器、安全带）；
// 「外面的东西」都是本测试在 mkdtemp 建的临时目录里自己摆的；测试只按进程号停自己起的进程。
import { spawn, spawnSync } from "node:child_process";
import { chmod, mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { deriveRealVerifyHcSession } from "@orca-board/host-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createSandbox,
  exists,
  listDir,
  managerCalls,
  recordMark,
  recordsSince,
  runEntry,
  type Sandbox,
} from "./real-verify.acceptance.e2e-helper.ts";
import { writeInstanceRecord, type InstanceRecord } from "./real-verify-instances.ts";

const ENTRY_PATH = resolve(import.meta.dirname, "real-verify.ts");
const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const WAIT_OPTS = { timeout: 6_000, interval: 50 };
const BoardMetaSchema = z.object({ pid: z.number().int().positive(), port: z.number().int().positive() });

const cleanups: Array<() => Promise<void>> = [];
const spawnedPids: number[] = [];

function isErrno(err: unknown, code: string): boolean {
  return err instanceof Error && "code" in err && err.code === code;
}

function killPidQuietly(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch (err: unknown) {
    if (!isErrno(err, "ESRCH")) throw err;
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (err: unknown) {
    if (isErrno(err, "ESRCH")) return false;
    if (isErrno(err, "EPERM")) return true;
    throw err;
  }
  const ps = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000 });
  return ps.error !== undefined || ps.status !== 0 || !ps.stdout.trim().startsWith("Z");
}

function isPortListening(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ host: "127.0.0.1", port });
    const finish = (open: boolean): void => {
      socket.removeAllListeners();
      socket.destroy();
      done(open);
    };
    socket.setTimeout(300);
    socket.once("connect", () => { finish(true); });
    socket.once("timeout", () => { finish(false); });
    socket.once("error", () => { finish(false); });
  });
}

afterEach(async () => {
  const pids = spawnedPids.splice(0).reverse();
  for (const pid of pids) killPidQuietly(pid);
  // 入口被强停时可能正在写记录，等它真退了再删目录，不然偶尔 ENOTEMPTY。
  await vi.waitFor(() => { expect(pids.filter(isPidAlive)).toEqual([]); }, WAIT_OPTS);
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function sandbox(): Promise<Sandbox> {
  const sb = await createSandbox();
  cleanups.push(sb.cleanup);
  return sb;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

async function plant(dir: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(resolve(dir, rel, ".."), { recursive: true });
    await writeFile(join(dir, rel), text, "utf8");
  }
}

/** Every file under `dir` with its content, so "nothing outside was deleted" is one comparison. */
async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    out[full.slice(dir.length + 1)] = await readFile(full, "utf8");
  }
  return out;
}

interface ForegroundServeHandle {
  readonly entryPid: number;
  readonly boardPid: number;
  readonly port: number;
  readonly instanceDir: string;
  readonly stop: () => void;
}

function standInBoardScript(metaFile: string): string {
  return `import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
const port = Number(process.env.ORCA_PORT);
const server = createServer((_req, res) => { res.end("{}"); });
server.listen(port, "127.0.0.1", () => {
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr !== null ? addr.port : port;
  writeFileSync(${JSON.stringify(metaFile)}, JSON.stringify({ pid: process.pid, port: actualPort }), "utf8");
});
setTimeout(() => process.exit(0), 60_000);
`;
}

async function startForegroundServe(sb: Sandbox, instanceName: string, metaTag: string): Promise<ForegroundServeHandle> {
  const boardScript = join(sb.root, `board-${metaTag}.mjs`);
  const metaFile = join(sb.root, `board-${metaTag}.json`);
  await writeFile(boardScript, standInBoardScript(metaFile), "utf8");
  const child = spawn(process.execPath, [ENTRY_PATH, "--instance", instanceName, "serve"], {
    cwd: REPO_ROOT,
    env: { ...sb.env, ORCA_SERVER_ENTRY: boardScript },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const entryPid = child.pid ?? -1;
  if (entryPid > 0) spawnedPids.push(entryPid);
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
  await vi.waitFor(async () => {
    expect(await exists(metaFile), `前台 serve (${instanceName}) 没写出元信息：\n${output}`).toBe(true);
  }, WAIT_OPTS);
  const meta = parseJson(await readFile(metaFile, "utf8"), BoardMetaSchema);
  spawnedPids.push(meta.pid);
  const instanceDir = join(sb.verifyRoot, instanceName);
  await vi.waitFor(async () => {
    expect(await isPortListening(meta.port), `前台 serve (${instanceName}) 端口没监听`).toBe(true);
    expect(await exists(join(instanceDir, "instance.json")), `前台 serve (${instanceName}) 没写 instance.json`).toBe(true);
  }, WAIT_OPTS);
  return {
    entryPid,
    boardPid: meta.pid,
    port: meta.port,
    instanceDir,
    stop: () => {
      killPidQuietly(meta.pid);
      killPidQuietly(entryPid);
    },
  };
}

function makeFakeRecord(instanceDir: string, instanceName: string, pid: number, cliPid: number | null): InstanceRecord {
  const now = new Date().toISOString();
  return {
    instanceName,
    hcSession: deriveRealVerifyHcSession(instanceDir),
    pid,
    cliPid,
    cwd: REPO_ROOT,
    ownedRuntimeDir: null,
    xdgStateHome: join(instanceDir, "hc-state"),
    xdgRuntimeDir: join(instanceDir, "run"),
    startedAt: now,
    updatedAt: now,
  };
}

const INSTALL = ["service", "install", "--timeout-ms", "500"];
const IS_DARWIN = process.platform === "darwin";
const SERVICE_FILE_RE = IS_DARWIN ? /^io\.orca-board\.s-[0-9a-f]{8}\.plist$/u : /^orca-board-[0-9a-f]{8}\.service$/u;

function expectCleanServiceManagerCalls(calls: readonly string[], serviceFile: string): void {
  if (IS_DARWIN) {
    const label = serviceFile.replace(/\.plist$/u, "");
    const bootoutAt = calls.findIndex((call) => /^launchctl bootout \S+\//u.test(call) && call.includes(`/${label}`));
    expect(bootoutAt, `没收到 launchctl bootout：\n${calls.join("\n")}`).toBeGreaterThanOrEqual(0);
    expect(calls.filter((call) => call.includes("io.orca-board.server"))).toEqual([]);
    return;
  }
  const disableAt = calls.findIndex((call) => /^systemctl .*\bdisable\b/u.test(call) && call.includes(serviceFile));
  expect(disableAt, `没收到停用：\n${calls.join("\n")}`).toBeGreaterThanOrEqual(0);
  expect(calls.slice(disableAt).some((call) => /^systemctl .*\bdaemon-reload\b/u.test(call)), `停用后没让 systemd 重新加载：\n${calls.join("\n")}`).toBe(true);
  expect(calls.filter((call) => call.includes("orca-board.service"))).toEqual([]);
}

it("#215 3 --clean：假服务管理器收到这份服务的停用和卸载，这份目录删掉，orca-board-verify/ 下别的实例不动", async () => {
  const sb = await sandbox();
  const keep = join(sb.verifyRoot, "keep-me");
  await plant(keep, { "keep.txt": "keep" });
  const dir = join(sb.verifyRoot, "clean-me");
  const install = await runEntry(sb, ["--instance", "clean-me", ...INSTALL]);
  const serviceFile = (await listDir(sb.serviceDir)).find((name) => SERVICE_FILE_RE.test(name)) ?? "";
  expect(serviceFile, `装服务这一步没装上：\n${install.stdout}\n${install.stderr}`).toMatch(SERVICE_FILE_RE);
  if (IS_DARWIN) await plant(dir, { "state/instance.txt": "instance-data" });
  expect(await exists(dir)).toBe(true);

  const callMark = (await managerCalls(sb)).length;
  const mark = await recordMark(sb);
  const run = await runEntry(sb, ["--instance", "clean-me", "--clean"]);
  expect(run.code, `${run.stdout}\n${run.stderr}`).toBe(0);
  expectCleanServiceManagerCalls((await managerCalls(sb)).slice(callMark), serviceFile);
  expect(await listDir(sb.serviceDir)).toEqual([]);
  expect(await exists(dir)).toBe(false);
  expect(await snapshot(keep)).toEqual({ "keep.txt": "keep" });
  expect((await recordsSince(sb, mark)).violations).toEqual([]);
});

it.each(["../outside", "Bad"])("#215 3 名字不合规（--instance %s）：--clean 拒绝，不调假 systemctl，什么都不删", async (name) => {
  const sb = await sandbox();
  const target = resolve(sb.verifyRoot, name);
  await plant(target, { "keep.txt": "keep", "state/keep.env": "KEEP=1" });
  const run = await runEntry(sb, ["--instance", name, "--clean"]);
  expect({
    timedOut: run.timedOut,
    exitedNonZero: run.code !== null && run.code !== 0,
    saysWhy: new RegExp(`--instance|${escapeRegExp(name)}`, "u").test(run.stderr),
    serviceManagerCalls: await managerCalls(sb),
    left: await snapshot(target),
  }, `${run.stdout}\n${run.stderr}`).toEqual({
    timedOut: false,
    exitedNonZero: true,
    saysWhy: true,
    serviceManagerCalls: [],
    left: { "keep.txt": "keep", "state/keep.env": "KEEP=1" },
  });
});

it("#215 3 想删 orca-board-verify/ 以外的东西（这份目录是指向外面的符号链接）：--clean 拒绝，不调假 systemctl，外面的东西一样不少", async () => {
  const sb = await sandbox();
  const outside = join(sb.root, "outside-target");
  const files = { "data/keep.txt": "keep", "state/keep.env": "KEEP=1", "config/config.toml": "[server]\n" };
  await plant(outside, files);
  await mkdir(sb.verifyRoot, { recursive: true });
  await symlink(outside, join(sb.verifyRoot, "linked"), "dir");
  const run = await runEntry(sb, ["--instance", "linked", "--clean"]);
  expect({
    timedOut: run.timedOut,
    exitedNonZero: run.code !== null && run.code !== 0,
    saysWhy: /linked|outside-target|orca-board-verify|symlink|symbolic link/iu.test(run.stderr),
    serviceManagerCalls: await managerCalls(sb),
    left: await snapshot(outside),
  }, `${run.stdout}\n${run.stderr}`).toEqual({
    timedOut: false,
    exitedNonZero: true,
    saysWhy: true,
    serviceManagerCalls: [],
    left: files,
  });
});

it("#1776 1、4 前台 serve 跑着时执行同名实例 --clean：进程退出、端口释放、--list 移除，同名实例能直接再起；兄弟实例不受影响", async () => {
  const sb = await sandbox();
  const target = await startForegroundServe(sb, "clean-serve", "clean-1");
  const sibling = await startForegroundServe(sb, "keep-serve", "keep-1");
  await plant(sibling.instanceDir, { "keep.txt": "keep" });

  const clean = await runEntry(sb, ["--instance", "clean-serve", "--clean"]);
  expect(clean.code, `${clean.stdout}\n${clean.stderr}`).toBe(0);

  await vi.waitFor(async () => {
    expect({
      entryAlive: isPidAlive(target.entryPid),
      boardAlive: isPidAlive(target.boardPid),
      portOpen: await isPortListening(target.port),
      dirExists: await exists(target.instanceDir),
    }, `${clean.stdout}\n${clean.stderr}`).toEqual({
      entryAlive: false,
      boardAlive: false,
      portOpen: false,
      dirExists: false,
    });
  }, WAIT_OPTS);

  const list = await runEntry(sb, ["--list"]);
  expect(list.code, `${list.stdout}\n${list.stderr}`).toBe(0);
  expect(list.stdout).not.toContain("clean-serve");
  expect(list.stdout).toContain("keep-serve");

  expect({
    siblingEntryAlive: isPidAlive(sibling.entryPid),
    siblingBoardAlive: isPidAlive(sibling.boardPid),
    siblingPortOpen: await isPortListening(sibling.port),
    siblingKeepFile: await readFile(join(sibling.instanceDir, "keep.txt"), "utf8"),
  }).toEqual({
    siblingEntryAlive: true,
    siblingBoardAlive: true,
    siblingPortOpen: true,
    siblingKeepFile: "keep",
  });

  const restarted = await startForegroundServe(sb, "clean-serve", "clean-2");
  expect(await isPortListening(restarted.port)).toBe(true);
  restarted.stop();
  sibling.stop();
});

it("#1776 2 实例记录里的进程号已被无关进程占用时，--clean 不误杀该进程", async () => {
  const sb = await sandbox();
  const decoy = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 60_000)"], { stdio: "ignore" });
  const decoyPid = decoy.pid ?? -1;
  expect(decoyPid).toBeGreaterThan(0);
  spawnedPids.push(decoyPid);

  const reusedDir = join(sb.verifyRoot, "reused-pid");
  await writeInstanceRecord(reusedDir, makeFakeRecord(reusedDir, "reused-pid", decoyPid, decoyPid));

  const clean = await runEntry(sb, ["--instance", "reused-pid", "--clean"]);
  expect(clean.code, `${clean.stdout}\n${clean.stderr}`).toBe(0);
  expect(isPidAlive(decoyPid)).toBe(true);
  expect(await exists(reusedDir)).toBe(false);
  killPidQuietly(decoyPid);
});

it("#1776 3 清不掉时 --clean 退出码非 0 并说明原因，不静静返回成功", async () => {
  const sb = await sandbox();
  const failingHc = join(sb.root, "fakebin", "hc-fail");
  await writeFile(failingHc, `#!/bin/sh\nif [ "$1" = "server" ] && [ "$2" = "stop" ]; then\n  echo "mock stop failure" >&2\n  exit 3\nfi\nexit 0\n`, { encoding: "utf8", mode: 0o755 });
  await chmod(failingHc, 0o755);

  const stuckDir = join(sb.verifyRoot, "stuck-clean");
  await plant(stuckDir, { "state/keep.txt": "keep" });

  const clean = await runEntry(sb, ["--instance", "stuck-clean", "--clean"], { ORCA_HC_BIN: failingHc });
  expect({
    timedOut: clean.timedOut,
    exitedNonZero: clean.code !== null && clean.code !== 0,
    saysWhy: /failed to stop|mock stop failure/iu.test(clean.stderr),
    dirKept: await exists(stuckDir),
  }, `${clean.stdout}\n${clean.stderr}`).toEqual({
    timedOut: false,
    exitedNonZero: true,
    saysWhy: true,
    dirKept: true,
  });
});
