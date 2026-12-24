// #1426 「有没有带时间的记录」按整个对话算：最后一条很长、一个对话两份文件、远端 AI 多且都有新记录，都不许拿改动时间顶上。
// 远端 150 份一轮装不下的那条在同名的 integration 测试里。
import { afterEach, beforeEach, expect, it } from "vitest";
import { MIN, NOW, iso } from "./board-activity-1124-test-fixture.ts";
import { listed, runFor, useFakeClock } from "./board-queue-lag-test-fixture.ts";
import {
  ONE_ROUND_MS, PLACES, agyStep, append, newFile, pushedTimes, remoteFiles, rounds, shown, stalledSince, startRecordScene,
  stopRecordScenes, timed, touch, untimed, type Conversation,
} from "./board-record-activity-test-fixture.ts";

const RECORD_MS = NOW - 61 * MIN;
const TOUCHED_MS = NOW - MIN;

beforeEach(useFakeClock);
afterEach(stopRecordScenes);

/** 末尾 16KB 里没有完整的带时间记录、末尾 64KB 里有。 */
const LONG_ENDINGS = [
  { ending: "最后一条带时间的记录有 60KB", content: timed(RECORD_MS - MIN) + timed(RECORD_MS, 60_000) },
  { ending: "带时间的记录后面跟着 60KB 没有时间的", content: timed(RECORD_MS) + untimed(30_000) + untimed(30_000) },
];

it.each(PLACES.flatMap((place) => LONG_ENDINGS.map((long) => ({ ...place, ...long }))))(
  "$where：$ending，照样读得到它的时间，再碰一下也不变，一次都没拿改动时间顶上",
  async ({ address, id, content }) => {
    const filePath = newFile(content, TOUCHED_MS);
    const scene = await startRecordScene({ conversations: { [address]: { filePath } } });
    await runFor(scene, 2 * ONE_ROUND_MS);
    expect(shown(scene, id)).toEqual(stalledSince(RECORD_MS));
    touch(filePath, Date.now());
    await runFor(scene, 3 * ONE_ROUND_MS);
    expect(shown(scene, id)).toEqual(stalledSince(RECORD_MS));
    expect(pushedTimes(scene, id)).toEqual([iso(RECORD_MS)]);
  },
);

const TWO_FILES: readonly { readonly files: string; readonly make: () => Conversation }[] = [
  {
    files: "完整那份没有带时间的记录、刚被碰过",
    make: () => ({ filePath: newFile(agyStep(RECORD_MS), RECORD_MS), fullFilePath: newFile(untimed(), TOUCHED_MS) }),
  },
  {
    files: "完整那份的记录更早、刚被碰过",
    make: () => ({ filePath: newFile(agyStep(RECORD_MS), RECORD_MS), fullFilePath: newFile(agyStep(RECORD_MS - MIN), TOUCHED_MS) }),
  },
  {
    files: "完整那份的记录更晚，两份都刚被碰过",
    make: () => ({ filePath: newFile(agyStep(RECORD_MS - MIN), TOUCHED_MS), fullFilePath: newFile(agyStep(RECORD_MS), TOUCHED_MS) }),
  },
  {
    files: "只有完整那份有带时间的记录，另一份刚被碰过",
    make: () => ({ filePath: newFile(untimed(), TOUCHED_MS), fullFilePath: newFile(agyStep(RECORD_MS), RECORD_MS) }),
  },
];

it.each(PLACES.flatMap((place) => TWO_FILES.map((two) => ({ ...place, ...two }))))(
  "$where：一个对话两份文件，$files：认两份记录里最晚的那条",
  async ({ address, id, make }) => {
    const scene = await startRecordScene({
      conversations: { [address]: make() },
      terminalPatch: { argv: ["agy"], status: { state: "working", app: "agy" } },
    });
    await runFor(scene, ONE_ROUND_MS);
    expect(listed(scene, id)?.provider).toBe("agy");
    expect(shown(scene, id)).toEqual(stalledSince(RECORD_MS));
    expect(pushedTimes(scene, id)).toEqual([iso(RECORD_MS)]);
  },
);

it("远端 40 个 AI 每轮都有新记录，文件都比 64KB 大：每一轮个个都更新，排在后面的不落下", async () => {
  const { ids, files, conversations } = remoteFiles(40, untimed(80_000) + timed(RECORD_MS), RECORD_MS);
  const scene = await startRecordScene({ conversations });
  for (let round = 1; round <= 3; round += 1) {
    const recordMs = Date.now();
    for (const filePath of files) append(filePath, timed(recordMs), recordMs);
    await rounds(scene, 1);
    await runFor(scene, 1_000);
    expect(ids.map((id) => shown(scene, id).lastActivityAt), `第 ${String(round)} 轮`).toEqual(ids.map(() => iso(recordMs)));
  }
});
