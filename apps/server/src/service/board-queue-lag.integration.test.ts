// #1356 另一台机器上的对话文件：一轮最多一次远程命令，没变过的不重读，动静时间照旧对。
// 假的 herdr-core 把收到的命令原样在本机跑，对着临时目录里的真文件；只数发了几条、带回多少字节，不认命令格式。
// 每份文件结尾都是压不动的乱码，「带回来没有」看字节数就知道。
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult, HerdrMachineView, RemoteExecParams } from "../adapters/herdr-types.ts";
import { MIN, NOW, iso } from "./board-activity-1124-test-fixture.ts";
import {
  BOX, BOX_B, DONE, LagCore, POLL_MS, PROMPT_MS, createLagScene, cwdOf, lagUntil, listed, makeTempDir, runFor, startScene,
  stopScenes, twoMachines, useFakeClock, worker, writeRecord, type LagScene, type RemoteReadRecord,
} from "./board-queue-lag-test-fixture.ts";

const ONE_ROUND_MS = POLL_MS + PROMPT_MS;
/** 一份文件的结尾有这么多压不动的字节；没变的文件加起来带回的都不该到这个数。 */
const TAIL_BYTES = 12_000;

beforeEach(useFakeClock);
afterEach(stopScenes);

/** 原样在本机跑；环境只给 PATH 和临时家目录，不继承跑测试的那个终端。 */
function runHere(params: RemoteExecParams, homeDir: string): HerdrExecResult {
  const [command = "", ...args] = params.argv;
  const done = spawnSync(command, args, {
    maxBuffer: 64 * 1024 * 1024, env: { PATH: process.env["PATH"], HOME: homeDir },
    ...(params.inputBase64 !== undefined ? { input: Buffer.from(params.inputBase64, "base64") } : {}),
  });
  return fakeHcExecResult({ stdout: done.stdout, stderr: done.stderr, code: done.status });
}

function touch(filePath: string, atMs: number): void {
  writeRecord(filePath, atMs, randomBytes((TAIL_BYTES * 3) / 4).toString("base64"));
}

/** 起好看板并跑过两轮；`files` 是终端地址 → 临时目录里的文件名，文件最后一条都在 1 分钟前。 */
async function remoteScene(files: Readonly<Record<string, string>>, machines: HerdrMachineView[] = [BOX]) {
  const root = makeTempDir();
  const fileOf = (address: string): string => join(root, files[address] ?? "");
  const addresses = Object.keys(files);
  for (const file of new Set(addresses.map(fileOf))) touch(file, NOW - MIN);
  const core = new LagCore(machines, addresses.map((a) => worker(a)));
  core.respond = (params) => runHere(params, root);
  const scene = createLagScene({ core, files: new Map(addresses.map((a) => [cwdOf(a), fileOf(a)])) });
  startScene(scene);
  await runFor(scene, 2 * POLL_MS);
  return { scene, fileOf };
}

const manyFiles = (count: number): Record<string, string> =>
  Object.fromEntries([...Array(count).keys()].map((i) => [`box/t${String(i + 1)}`, `s${String(i + 1)}.jsonl`]));

/** 正好跑一轮，返回这一轮发出去的远程命令。 */
async function oneRound(scene: LagScene): Promise<readonly RemoteReadRecord[]> {
  const before = scene.core.reads.length;
  await runFor(scene, POLL_MS);
  return scene.core.reads.slice(before);
}

const bytesOf = (reads: readonly RemoteReadRecord[]): number => reads.reduce((sum, read) => sum + read.stdoutBytes, 0);
const movedAt = (scene: LagScene, id: string): string | undefined => listed(scene, id)?.lastActivityAt;
const allMovedAt = (scene: LagScene, count: number): (string | undefined)[] =>
  [...Array(count).keys()].map((i) => movedAt(scene, `m2:t${String(i + 1)}`));

// 假时钟要走几千步、带 120 个 AI 读真文件，单测的时限装不下，放这里（#1700）。
it.each([1, 10])("跑满 %i 分钟后，本机和另一台机器各一条状态变化，都在 1 秒内写进列表和事件流", async (minutes) => {
  const { terminals, files } = twoMachines(60);
  const core = new LagCore([BOX], terminals);
  core.readDelayMs.set(BOX.name, 100);
  const scene = createLagScene({ core, files });
  startScene(scene);
  await runFor(scene, minutes * MIN);
  scene.core.setStatus("t1", DONE);
  scene.core.setStatus("box/t2", DONE);
  const replied = (id: string): boolean => listed(scene, id)?.status === "new_reply" &&
    scene.events.some((e) => e.kind === "agent_upserted" && e.agent.id === id && e.agent.status === "new_reply");
  const lagMs = await lagUntil(scene, () => replied("m1:t1") && replied("m2:t2"));
  expect(lagMs, `跑满 ${String(minutes)} 分钟后，状态晚了多少毫秒`).toBeLessThanOrEqual(PROMPT_MS);
});

it("8 个 AI 的文件都没变：一轮最多一次远程命令，不把没变的内容带回来，动静时间还是原来的", async () => {
  const { scene } = await remoteScene(manyFiles(8));
  const reads = await oneRound(scene);
  expect(reads.length, "一轮发了几次远程命令").toBeLessThanOrEqual(1);
  expect(bytesOf(reads), "文件都没变，带回的字节数").toBeLessThan(TAIL_BYTES);
  expect(allMovedAt(scene, 8)).toEqual(Array(8).fill(iso(NOW - MIN)));
});

it("8 个里变了一个：还是一次远程命令，只带回变的那个，动静时间一轮之内更新，别的不动", async () => {
  const { scene, fileOf } = await remoteScene(manyFiles(8));
  const at = Date.now();
  touch(fileOf("box/t3"), at);
  const reads = await oneRound(scene);
  expect(reads.length, "一轮发了几次远程命令").toBeLessThanOrEqual(1);
  expect(bytesOf(reads), "只变了一个，带回的字节数").toBeLessThan(3 * TAIL_BYTES);
  expect(await lagUntil(scene, () => movedAt(scene, "m2:t3") === iso(at))).toBeLessThanOrEqual(PROMPT_MS);
  expect(movedAt(scene, "m2:t4")).toBe(iso(NOW - MIN));
});

it("8 个全变了：也只用一次远程命令，个个都更新", async () => {
  const { scene, fileOf } = await remoteScene(manyFiles(8));
  const at = Date.now();
  for (let i = 1; i <= 8; i += 1) touch(fileOf(`box/t${String(i)}`), at);
  const reads = await oneRound(scene);
  expect(reads.length, "一轮发了几次远程命令").toBeLessThanOrEqual(1);
  await runFor(scene, PROMPT_MS);
  expect(allMovedAt(scene, 8)).toEqual(Array(8).fill(iso(at)));
});

it("有一个文件没了：不连累别的，自己的动静时间不往回退；文件回来以后接着更新", async () => {
  const { scene, fileOf } = await remoteScene(manyFiles(3));
  rmSync(fileOf("box/t1"));
  const at = Date.now();
  touch(fileOf("box/t2"), at);
  const reads = await oneRound(scene);
  await runFor(scene, PROMPT_MS);
  expect(reads.length, "一轮发了几次远程命令").toBeLessThanOrEqual(1);
  expect([movedAt(scene, "m2:t1"), movedAt(scene, "m2:t2"), movedAt(scene, "m2:t3")]).toEqual([iso(NOW - MIN), iso(at), iso(NOW - MIN)]);
  const backAt = Date.now();
  touch(fileOf("box/t1"), backAt);
  await runFor(scene, ONE_ROUND_MS);
  expect(movedAt(scene, "m2:t1")).toBe(iso(backAt));
});

it("两个 AI 共用一个文件：一次命令两个都更新；关掉一个，另一个照样更新", async () => {
  const { scene, fileOf } = await remoteScene({ "box/t1": "same.jsonl", "box/t2": "same.jsonl" });
  const at = Date.now();
  touch(fileOf("box/t1"), at);
  const reads = await oneRound(scene);
  await runFor(scene, PROMPT_MS);
  expect(reads.length, "一轮发了几次远程命令").toBeLessThanOrEqual(1);
  expect([movedAt(scene, "m2:t1"), movedAt(scene, "m2:t2")]).toEqual([iso(at), iso(at)]);
  scene.core.shut("box/t1");
  await runFor(scene, PROMPT_MS);
  const laterAt = Date.now();
  touch(fileOf("box/t2"), laterAt);
  await runFor(scene, ONE_ROUND_MS);
  expect([movedAt(scene, "m2:t1"), movedAt(scene, "m2:t2")]).toEqual([undefined, iso(laterAt)]);
});

it("文件名里有空格、引号、中文：照样读得对", async () => {
  const names = { "box/t1": "with space.jsonl", "box/t2": "it's \"quoted\" $HOME.jsonl", "box/t3": "对话 记录.jsonl" };
  const { scene, fileOf } = await remoteScene(names);
  const at = Date.now();
  for (const address of Object.keys(names)) touch(fileOf(address), at);
  const reads = await oneRound(scene);
  await runFor(scene, PROMPT_MS);
  expect(reads.length, "一轮发了几次远程命令").toBeLessThanOrEqual(1);
  expect(["m2:t1", "m2:t2", "m2:t3"].map((id) => movedAt(scene, id))).toEqual([iso(at), iso(at), iso(at)]);
});

it("上一轮的远程命令 1 分钟没回：这台不再加新的；回了以后也不补发攒下的那些轮", async () => {
  const { scene } = await remoteScene(manyFiles(2));
  scene.core.readDelayMs.set(BOX.name, MIN);
  const before = scene.core.reads.length;
  await runFor(scene, MIN);
  scene.core.readDelayMs.set(BOX.name, 0);
  await runFor(scene, POLL_MS);
  expect(scene.core.reads.length - before, "堵着的那次，加上通了以后的一轮").toBeLessThanOrEqual(2);
});

it("两台远端各查各的：一台每次要 12 秒，另一台一轮最多一次命令，动静照样按时到；慢的那台读完也更新", async () => {
  const { scene, fileOf } = await remoteScene({ "box/t1": "a.jsonl", "box-b/t1": "b.jsonl" }, [BOX, BOX_B]);
  scene.core.readDelayMs.set(BOX.name, 12_000);
  await runFor(scene, 2 * POLL_MS);
  const at = Date.now();
  touch(fileOf("box/t1"), at);
  touch(fileOf("box-b/t1"), at);
  const reads = await oneRound(scene);
  expect(reads.filter((read) => read.machine === BOX_B.name).length).toBeLessThanOrEqual(1);
  expect(await lagUntil(scene, () => movedAt(scene, "m3:t1") === iso(at)), "快的那台晚了多少毫秒").toBeLessThanOrEqual(PROMPT_MS);
  await runFor(scene, 30_000);
  expect(movedAt(scene, "m2:t1")).toBe(iso(at));
});
