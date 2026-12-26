// #1426 对话文件只被碰了改动时间、内容没变，不算动静：列表和推给页面的「最近一次动静」「停住」只认记录里的时间。
// 本机、远端用同一张表；造法见 board-record-activity-test-fixture.ts。
import { writeFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { MIN, NOW, iso } from "./board-activity-1124-test-fixture.ts";
import { runFor, useFakeClock } from "./board-queue-lag-test-fixture.ts";
import {
  HOUR, ONE_ROUND_MS, PLACES, append, jump, newFile, pushedTimes, shown, stalledSince, startRecordScene, stopRecordScenes,
  timed, touch, untimed,
} from "./board-record-activity-test-fixture.ts";

beforeEach(useFakeClock);
afterEach(stopRecordScenes);

it.each(PLACES)("$where：每满一小时被碰一下，1 小时、2 小时都还是最后一条记录的时间，照样标停住；来了新记录一轮之内往前走", async ({ address, id }) => {
  const recordMs = NOW - MIN;
  const filePath = newFile(timed(recordMs - MIN) + timed(recordMs), recordMs);
  const scene = await startRecordScene({ conversations: { [address]: { filePath } } });
  expect(shown(scene, id)).toEqual({ lastActivityAt: iso(recordMs), anomaly: null });
  for (const hours of [1, 2]) {
    await jump(scene, HOUR);
    touch(filePath, Date.now());
    await runFor(scene, 2 * ONE_ROUND_MS);
    expect(shown(scene, id), `碰过 ${String(hours)} 次`).toEqual(stalledSince(recordMs));
  }
  expect(pushedTimes(scene, id)).toEqual([iso(recordMs)]);
  const newRecordMs = Date.now();
  append(filePath, timed(newRecordMs), newRecordMs);
  await runFor(scene, ONE_ROUND_MS);
  expect(shown(scene, id)).toEqual({ lastActivityAt: iso(newRecordMs), anomaly: null });
  expect(pushedTimes(scene, id)).toEqual([iso(recordMs), iso(newRecordMs)]);
});

it.each(PLACES)("$where：看板起来之前就被碰过，61 分钟没有新记录的，写的是 61 分钟前、从那时起停住", async ({ address, id }) => {
  const filePath = newFile(timed(NOW - 61 * MIN), NOW - MIN);
  const scene = await startRecordScene({ conversations: { [address]: { filePath } } });
  await runFor(scene, ONE_ROUND_MS);
  expect(shown(scene, id)).toEqual(stalledSince(NOW - 61 * MIN));
  expect(pushedTimes(scene, id)).toEqual([iso(NOW - 61 * MIN)]);
});

it.each(PLACES)("$where：新记录的时间比改动时间早，写的是记录的时间", async ({ where, address, id }) => {
  const oldMs = NOW - (where === "remote" ? 80 : 50) * MIN;
  const newMs = NOW - (where === "remote" ? 60 : 30) * MIN;
  const filePath = newFile(timed(oldMs), oldMs);
  const scene = await startRecordScene({ conversations: { [address]: { filePath } } });
  append(filePath, timed(newMs), NOW);
  await runFor(scene, 2 * ONE_ROUND_MS);
  expect(shown(scene, id)).toEqual(stalledSince(newMs));
  expect(pushedTimes(scene, id)).toEqual([iso(oldMs), iso(newMs)]);
});

it.each(PLACES)("$where：大小没变、改动时间变了，照旧重读：内容换成更晚的记录就跟着往前走", async ({ address, id }) => {
  const filePath = newFile(timed(NOW - 10 * MIN), NOW - 10 * MIN);
  const scene = await startRecordScene({ conversations: { [address]: { filePath } } });
  writeFileSync(filePath, timed(NOW - 5 * MIN));
  touch(filePath, NOW - 4 * MIN);
  await runFor(scene, ONE_ROUND_MS);
  expect(shown(scene, id)).toEqual({ lastActivityAt: iso(NOW - 5 * MIN), anomaly: null });
});

it.each(PLACES.flatMap((place) => [{ ...place, padBytes: 0 }, { ...place, padBytes: 40_000 }]))(
  "$where：一条带时间的记录都没有（每条垫 $padBytes 字节），照旧按改动时间；等有了带时间的，改认记录",
  async ({ where, address, id, padBytes }) => {
    const startMs = NOW - (where === "remote" ? 60 : 40) * MIN;
    const filePath = newFile(untimed(padBytes), startMs);
    const scene = await startRecordScene({ conversations: { [address]: { filePath } } });
    await runFor(scene, 2 * ONE_ROUND_MS);
    expect(shown(scene, id)).toEqual(stalledSince(startMs));
    const modifiedMs = Date.now();
    append(filePath, untimed(padBytes), modifiedMs);
    await runFor(scene, 2 * ONE_ROUND_MS);
    expect(shown(scene, id)).toEqual({ lastActivityAt: iso(modifiedMs), anomaly: null });
    const recordMs = Date.now();
    append(filePath, timed(recordMs), recordMs);
    await runFor(scene, ONE_ROUND_MS);
    await jump(scene, HOUR);
    touch(filePath, Date.now());
    await runFor(scene, 2 * ONE_ROUND_MS);
    expect(shown(scene, id)).toEqual(stalledSince(recordMs));
  },
);
