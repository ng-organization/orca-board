// #1426 数据库里存着的动静时间：读到了记录就不看它；没有带时间的记录、机器连不上、文件读不到时照旧用它。
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { MIN, NOW, iso } from "./board-activity-1124-test-fixture.ts";
import { BOX, runFor, useFakeClock } from "./board-queue-lag-test-fixture.ts";
import {
  ONE_ROUND_MS, PLACES, newFile, pushedTimes, shown, stalledSince, startRecordScene, stopRecordScenes, timed, untimed,
} from "./board-record-activity-test-fixture.ts";

beforeEach(useFakeClock);
afterEach(stopRecordScenes);

it.each(PLACES)("$where：重启看板，数据库里存着被碰出来的时间，写的还是最后一条记录的时间", async ({ address, id }) => {
  const recordMs = NOW - 61 * MIN;
  const filePath = newFile(timed(recordMs), recordMs);
  const scene = await startRecordScene({ conversations: { [address]: { filePath, storedAtMs: NOW - MIN } } });
  await runFor(scene, 2 * ONE_ROUND_MS);
  expect(shown(scene, id)).toEqual(stalledSince(recordMs));
  expect(pushedTimes(scene, id)).toEqual([iso(recordMs)]);
});

it.each(PLACES.flatMap((place) => {
  const laterMin = place.where === "remote" ? 60 : 30;
  const earlierMin = place.where === "remote" ? 80 : 50;
  return [
    { ...place, later: "改动时间", modifiedMs: NOW - laterMin * MIN, storedAtMs: NOW - earlierMin * MIN },
    { ...place, later: "数据库里的", modifiedMs: NOW - earlierMin * MIN, storedAtMs: NOW - laterMin * MIN },
  ];
}))("$where：没有带时间的记录，$later 更晚，照旧取它", async ({ address, id, modifiedMs, storedAtMs }) => {
  const filePath = newFile(untimed(), modifiedMs);
  const scene = await startRecordScene({ conversations: { [address]: { filePath, storedAtMs } } });
  await runFor(scene, 2 * ONE_ROUND_MS);
  expect(shown(scene, id)).toEqual(stalledSince(Math.max(modifiedMs, storedAtMs)));
});

/** 目录打得开、读不出内容：本机读的时候报错，远端当成没有这份文件。 */
const UNREADABLE = [
  { why: "文件没了", pathOf: (filePath: string) => { rmSync(filePath); return filePath; } },
  { why: "那个位置是个目录", pathOf: (filePath: string) => dirname(filePath) },
];

it.each(PLACES.flatMap((place) => UNREADABLE.map((unreadable) => ({ ...place, ...unreadable }))))(
  "$where：$why，读不到，照旧用数据库里的时间",
  async ({ where, address, id, pathOf }) => {
    const storedAtMs = NOW - (where === "remote" ? 60 : 30) * MIN;
    const filePath = pathOf(newFile(timed(NOW - 61 * MIN), NOW - MIN));
    const scene = await startRecordScene({ conversations: { [address]: { filePath, storedAtMs } } });
    await runFor(scene, 4 * ONE_ROUND_MS);
    expect(shown(scene, id)).toEqual(stalledSince(storedAtMs));
  },
);

it("远端机器连不上，照旧用数据库里的时间", async () => {
  const storedAtMs = NOW - 60 * MIN;
  const scene = await startRecordScene({
    conversations: { "box/t1": { filePath: newFile(timed(NOW - 61 * MIN), NOW - MIN), storedAtMs } },
    machines: [{ ...BOX, state: "unreachable" }],
  });
  expect(shown(scene, "m2:t1")).toEqual(stalledSince(storedAtMs));
  expect(scene.core.reads).toEqual([]);
});
