// #1434 写记录那台机器的钟比看板快 5 秒以上：最后一条记录第一次读时还「没到时候」，先跳过；
// 文件之后不再变，过了那个时刻也要认它，不停在前一条。没有跳过记录的，文件没变就不重读内容。
import { afterEach, beforeEach, expect, it } from "vitest";
import { MIN, NOW } from "./board-activity-1124-test-fixture.ts";
import { runFor, useFakeClock, type LagScene } from "./board-queue-lag-test-fixture.ts";
import {
  ONE_ROUND_MS, PLACES, lastPushed, newFile, shown, stalledSince, startRecordScene, stopRecordScenes, timed, untimed,
} from "./board-record-activity-test-fixture.ts";

const RECORD_MS = NOW - 61 * MIN;
/** 快 30 秒的钟写下的时刻。 */
const AHEAD_MS = NOW + 30_000;
/** 允许的钟差：这么近的「未来」本来就当成现在。 */
const TOLERANCE_MS = 5_000;
/** 远远小于任何一份测试文件的末尾，又装得下「没变」这种回答。 */
const NO_CONTENT_BYTES = 200;
const PAD_BYTES = 4_000;

beforeEach(useFakeClock);
afterEach(stopRecordScenes);

/** 接下来三轮，每条远程命令带回多少字节。 */
async function bytesOfNextRounds(scene: LagScene): Promise<readonly number[]> {
  const before = scene.core.reads.length;
  await runFor(scene, 3 * ONE_ROUND_MS);
  return scene.core.reads.slice(before).map((read) => read.stdoutBytes);
}

function expectNothingReread(bytes: readonly number[]): void {
  expect(bytes.length, "照样每轮问一次变没变").toBeGreaterThanOrEqual(3);
  expect(Math.max(...bytes), "一轮最多带回的字节数").toBeLessThan(NO_CONTENT_BYTES);
}

const BEFORE_IT = [
  { earlier: "前面有一条 61 分钟前的", content: timed(RECORD_MS) },
  { earlier: "前面没有别的记录", content: "" },
];

it.each(PLACES.flatMap((place) => BEFORE_IT.map((before) => ({ ...place, ...before }))))(
  "$where：最后一条记录的时刻比看板的钟快 30 秒，$earlier；文件不再变，过了那个时刻显示它的时间，不标停住",
  async ({ address, id, content }) => {
    const filePath = newFile(content + timed(AHEAD_MS), AHEAD_MS);
    const scene = await startRecordScene({ conversations: { [address]: { filePath } } });
    await runFor(scene, 40_000);
    const now = shown(scene, id);
    expect(Math.abs(Date.parse(now.lastActivityAt ?? "") - AHEAD_MS), `显示的是 ${String(now.lastActivityAt)}`)
      .toBeLessThanOrEqual(TOLERANCE_MS);
    expect(now.anomaly).toBeNull();
    expect(lastPushed(scene, id)).toEqual(now);
  },
);

it("远端跳过的记录到了时候、认过以后，文件没变就不再重读内容", async () => {
  const filePath = newFile(timed(RECORD_MS, PAD_BYTES) + timed(AHEAD_MS, PAD_BYTES), AHEAD_MS);
  const scene = await startRecordScene({ conversations: { "box/t1": { filePath } } });
  await runFor(scene, 40_000);
  expect(shown(scene, "m2:t1").anomaly, "已经认了那条记录").toBeNull();
  expectNothingReread(await bytesOfNextRounds(scene));
});

it.each([
  { what: "最后一条是普通记录", content: timed(RECORD_MS, PAD_BYTES), modifiedMs: RECORD_MS },
  { what: "一条带时间的都没有", content: untimed(PAD_BYTES), modifiedMs: RECORD_MS },
  { what: "80KB 都没有时间", content: untimed(80_000), modifiedMs: RECORD_MS },
])("远端文件没变、也没有跳过的记录（$what）：后面每轮都不重读内容", async ({ content, modifiedMs }) => {
  const scene = await startRecordScene({ conversations: { "box/t1": { filePath: newFile(content, modifiedMs) } } });
  await runFor(scene, 2 * ONE_ROUND_MS);
  expect(shown(scene, "m2:t1")).toEqual(stalledSince(RECORD_MS));
  expectNothingReread(await bytesOfNextRounds(scene));
});
