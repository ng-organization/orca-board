// #1426 读对话时断时续：数据库里存着的动静时间不许盖住记录的时间。读到过记录的，之后读不到也不再看它；
// 看板刚起来、头两轮没读到的，先不显示时间，也不许把它先记进去；连着三轮没读到，才照旧用它。
import { mkdirSync, rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult } from "../adapters/herdr-types.ts";
import { MIN, NOW, iso } from "./board-activity-1124-test-fixture.ts";
import { BOX, POLL_MS, runFor, useFakeClock, type LagCore } from "./board-queue-lag-test-fixture.ts";
import {
  ONE_ROUND_MS, PLACES, append, newFile, pushedTimes, shown, stalledSince, startRecordScene, stopRecordScenes, timed,
} from "./board-record-activity-test-fixture.ts";

const RECORD_MS = NOW - 61 * MIN;
const STORED_MS = NOW - MIN;
const REMOTE = { address: "box/t1", id: "m2:t1" };

beforeEach(useFakeClock);
afterEach(stopRecordScenes);

/** 机器连着，但这一轮没读到：每条是远程命令回来的样子。 */
const BAD_ANSWERS: readonly { readonly how: string; readonly answer: () => HerdrExecResult }[] = [
  { how: "读超时", answer: () => fakeHcExecResult({ timedOut: true, code: null }) },
  { how: "命令回了一堆乱的", answer: () => fakeHcExecResult({ stdout: "garbage" }) },
  { how: "那份文件读的时候出错", answer: () => fakeHcExecResult({ stdout: "ERR\nEND\n" }) },
  { how: "末尾没带回来", answer: () => fakeHcExecResult({ stdout: `OK 1:1 100 ${String(STORED_MS)} -\nEND\n` }) },
];

/** 把路径上的文件换成一个打不开内容的目录。 */
function replaceWithDirectory(filePath: string): void {
  rmSync(filePath);
  mkdirSync(`${filePath}/inner`, { recursive: true });
}

interface Breakage {
  readonly how: string;
  readonly address: string;
  readonly id: string;
  readonly breakIt: (target: { readonly core: LagCore; readonly filePath: string }) => void;
}

const BREAKAGES: readonly Breakage[] = [
  { how: "远端机器断线", ...REMOTE, breakIt: ({ core }) => { core.machines = [{ ...BOX, state: "unreachable" }]; } },
  ...BAD_ANSWERS.map(({ how, answer }) => ({ how: `远端${how}`, ...REMOTE, breakIt: ({ core }: { readonly core: LagCore }) => { core.respond = answer; } })),
  ...PLACES.map(({ where, address, id }) => ({
    how: `${where} 文件没了`, address, id, breakIt: ({ filePath }: { readonly filePath: string }) => { rmSync(filePath); },
  })),
  { how: "本机文件读的时候出错", address: "t1", id: "m1:t1", breakIt: ({ filePath }) => { replaceWithDirectory(filePath); } },
];

it.each(BREAKAGES)("读到过记录以后，$how：数据库里更晚的时间一直不顶上来；恢复以后来了新记录，照常往前走", async ({ address, id, breakIt }) => {
  const filePath = newFile(timed(RECORD_MS), RECORD_MS);
  const scene = await startRecordScene({ conversations: { [address]: { filePath, storedAtMs: STORED_MS } } });
  const { machines, respond } = scene.core;
  breakIt({ core: scene.core, filePath });
  await runFor(scene, 5 * ONE_ROUND_MS);
  expect(shown(scene, id).lastActivityAt, "读不到的时候").toBe(iso(RECORD_MS));
  scene.core.machines = machines;
  scene.core.respond = respond;
  rmSync(filePath, { recursive: true, force: true });
  append(filePath, timed(RECORD_MS), RECORD_MS);
  await runFor(scene, 2 * ONE_ROUND_MS);
  expect(shown(scene, id), "恢复以后").toEqual(stalledSince(RECORD_MS));
  expect(pushedTimes(scene, id)).toEqual([iso(RECORD_MS)]);
  const newRecordMs = Date.now();
  append(filePath, timed(newRecordMs), newRecordMs);
  await runFor(scene, 2 * ONE_ROUND_MS);
  expect(shown(scene, id)).toEqual({ lastActivityAt: iso(newRecordMs), anomaly: null });
});

/** 前 `count` 条远程命令都回 `answer`，后面的照常跑。 */
function failFirst(core: LagCore, count: number, answer: () => HerdrExecResult): void {
  const { respond } = core;
  let failed = 0;
  core.respond = (params) => {
    if (failed >= count) return respond(params);
    failed += 1;
    return answer();
  };
}

it.each(BAD_ANSWERS)("看板刚起来，远端头两轮$how：先不显示时间；下一轮读到了，写的是记录的时间，没推过数据库里的", async ({ answer }) => {
  const scene = await startRecordScene({
    conversations: { [REMOTE.address]: { filePath: newFile(timed(RECORD_MS), RECORD_MS), storedAtMs: STORED_MS } },
    beforeStart: (core) => { failFirst(core, 2, answer); },
  });
  expect(scene.core.reads.length, "头两轮都读过了").toBe(2);
  expect(shown(scene, REMOTE.id)).toEqual({ lastActivityAt: undefined, anomaly: null });
  await runFor(scene, 2 * ONE_ROUND_MS);
  expect(shown(scene, REMOTE.id)).toEqual(stalledSince(RECORD_MS));
  expect(pushedTimes(scene, REMOTE.id)).toEqual([iso(RECORD_MS)]);
});

it("看板刚起来，本机文件头两轮读的时候出错：先不显示时间；下一轮读到了，写的是记录的时间，没推过数据库里的", async () => {
  const filePath = newFile("", RECORD_MS);
  replaceWithDirectory(filePath);
  const scene = await startRecordScene({ conversations: { t1: { filePath, storedAtMs: STORED_MS } } });
  expect(shown(scene, "m1:t1")).toEqual({ lastActivityAt: undefined, anomaly: null });
  rmSync(filePath, { recursive: true });
  append(filePath, timed(RECORD_MS), RECORD_MS);
  await runFor(scene, ONE_ROUND_MS);
  expect(shown(scene, "m1:t1").lastActivityAt).toBe(iso(RECORD_MS));
  // 「停住」是下一轮判定才标上的。
  await runFor(scene, POLL_MS);
  expect(shown(scene, "m1:t1")).toEqual(stalledSince(RECORD_MS));
  expect(pushedTimes(scene, "m1:t1")).toEqual([iso(RECORD_MS)]);
});

it("看板起来以后远端连着三轮读超时，判成读不到：照旧用数据库里的时间", async () => {
  const storedAtMs = NOW - 60 * MIN;
  const scene = await startRecordScene({
    conversations: { [REMOTE.address]: { filePath: newFile(timed(RECORD_MS), RECORD_MS), storedAtMs } },
    beforeStart: (core) => { core.respond = () => fakeHcExecResult({ timedOut: true, code: null }); },
  });
  expect(shown(scene, REMOTE.id)).toEqual({ lastActivityAt: undefined, anomaly: null });
  await runFor(scene, 2 * ONE_ROUND_MS);
  expect(shown(scene, REMOTE.id)).toEqual(stalledSince(storedAtMs));
});
