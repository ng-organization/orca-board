// #1426 「有没有带时间的记录」按整个对话算：远端一轮装不下，也不许拿改动时间顶上。
// 放 integration 层：远程读取命令每轮真起本机子进程跑，读 150 个真文件。
import { afterEach, beforeEach, expect, it } from "vitest";
import { MIN, NOW, iso } from "./board-activity-1124-test-fixture.ts";
import { useFakeClock } from "./board-queue-lag-test-fixture.ts";
import {
  HOUR, jump, pushedTimes, remoteFiles, rounds, shown, stalledSince, startRecordScene, stopRecordScenes, timed, touch, untimed,
} from "./board-record-activity-test-fixture.ts";

const RECORD_MS = NOW - 61 * MIN;
const TOUCHED_MS = NOW - MIN;

beforeEach(useFakeClock);
afterEach(stopRecordScenes);

it("远端 150 份文件一轮装不下：没带回来的算还没读到，不拿改动时间、也不拿数据库里的时间顶上，后面几轮补上；全被碰过一遍也一样", async () => {
  const { ids, files, conversations } = remoteFiles(150, untimed(20_000) + timed(RECORD_MS), TOUCHED_MS, { storedAtMs: TOUCHED_MS });
  const scene = await startRecordScene({ conversations });
  await rounds(scene, 6);
  expect(ids.map((id) => shown(scene, id))).toEqual(ids.map(() => stalledSince(RECORD_MS)));
  await jump(scene, HOUR);
  for (const filePath of files) touch(filePath, Date.now());
  await rounds(scene, 6);
  expect(ids.map((id) => shown(scene, id))).toEqual(ids.map(() => stalledSince(RECORD_MS)));
  expect(ids.map((id) => pushedTimes(scene, id)), "从头到尾没推过别的时间").toEqual(ids.map(() => [iso(RECORD_MS)]));
});
