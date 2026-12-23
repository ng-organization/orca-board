// #1426 「有没有带时间的记录」按整个对话算：最后一条很长、一个对话两份文件、远端一轮装不下，都不许拿改动时间顶上。
import { afterEach, beforeEach, expect, it } from "vitest";
import { MIN, NOW, iso } from "./board-activity-1124-test-fixture.ts";
import { POLL_MS, listed, runFor, useFakeClock, type LagScene } from "./board-queue-lag-test-fixture.ts";
import {
  HOUR, ONE_ROUND_MS, PLACES, agyStep, append, jump, newFile, pushedTimes, shown, stalledSince, startRecordScene,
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

/** 远端这几个 AI 的对话文件：终端名 → 文件。 */
function remoteFiles(count: number, content: string, modifiedMs: number, stored: Pick<Conversation, "storedAtMs"> = {}) {
  const names = [...Array(count).keys()].map((i) => `t${String(i + 1)}`);
  const files = new Map(names.map((name) => [name, newFile(content, modifiedMs)]));
  const conversations = Object.fromEntries([...files].map(([name, filePath]) => [`box/${name}`, { filePath, ...stored }]));
  return { ids: names.map((name) => `m2:${name}`), files: [...files.values()], conversations };
}

/** 跑 `count` 轮，每轮最多一条远程命令。 */
async function rounds(scene: LagScene, count: number): Promise<void> {
  for (let round = 1; round <= count; round += 1) {
    const before = scene.core.reads.length;
    await runFor(scene, POLL_MS);
    expect(scene.core.reads.length - before, "一轮发了几条远程命令").toBeLessThanOrEqual(1);
  }
}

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
