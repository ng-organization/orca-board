// #1434 数据库里存着的动静时间只临时顶着：后来读到了带时间的记录，就改回记录的时间，往回退也改；
// 只退数据库带来的那一份，看板起来以后真看到的动静（状态变了、标题变了、有新消息）不退。
import { mkdirSync, rmSync } from "node:fs";
import { AgentIdSchema } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { MIN, NOW, iso } from "./board-activity-1124-test-fixture.ts";
import { BOX, DONE, makeTempDir, runFor, settle, useFakeClock, type LagScene } from "./board-queue-lag-test-fixture.ts";
import {
  ONE_ROUND_MS, PLACES, append, lastPushed, newFile, pushedTimes, shown, stalledSince, startRecordScene, stopRecordScenes, timed,
  type Place, type RecordSceneOptions,
} from "./board-record-activity-test-fixture.ts";

const RECORD_MS = NOW - 61 * MIN;
const STORED_MS = NOW - 5 * MIN;
const FROM_STORE = { lastActivityAt: iso(STORED_MS), anomaly: null };
const REMOTE = { address: "box/t1", id: "m2:t1" };
const UNREACHABLE = [{ ...BOX, state: "unreachable" as const }];

beforeEach(useFakeClock);
afterEach(stopRecordScenes);

/** 看板起来时远端连不上；对话文件最后一条记录是 61 分钟前，数据库里存着 5 分钟前。 */
const startUnreachable = (options: Partial<RecordSceneOptions> = {}): Promise<LagScene> => startRecordScene({
  conversations: { [REMOTE.address]: { filePath: newFile(timed(RECORD_MS), RECORD_MS), storedAtMs: STORED_MS } },
  machines: UNREACHABLE, ...options,
});

/** 整份终端列表重推一遍，再过一轮。 */
async function resync(scene: LagScene): Promise<void> {
  scene.core.resync();
  await runFor(scene, ONE_ROUND_MS);
}

/** 列表和页面都改回了记录的时间、标了停住；之后再重推一遍列表也不变。 */
async function expectBackToRecord(scene: LagScene, id: string): Promise<void> {
  expect(shown(scene, id), "列表").toEqual(stalledSince(RECORD_MS));
  expect(lastPushed(scene, id), "页面").toEqual(stalledSince(RECORD_MS));
  await resync(scene);
  await runFor(scene, 2 * ONE_ROUND_MS);
  expect(shown(scene, id), "重推列表以后").toEqual(stalledSince(RECORD_MS));
  expect(pushedTimes(scene, id)).toEqual([iso(STORED_MS), iso(RECORD_MS)]);
}

it.each([
  { between: "直接连上", meanwhile: (scene: LagScene) => runFor(scene, ONE_ROUND_MS) },
  { between: "连上之前列表重推过一遍", meanwhile: resync },
])("看板起来时远端连不上，先用数据库里的时间；$between，读到记录后改回记录的时间、标停住", async ({ meanwhile }) => {
  const scene = await startUnreachable();
  expect(shown(scene, REMOTE.id)).toEqual(FROM_STORE);
  await meanwhile(scene);
  expect(shown(scene, REMOTE.id)).toEqual(FROM_STORE);
  scene.core.machines = [BOX];
  await runFor(scene, 3 * ONE_ROUND_MS);
  await expectBackToRecord(scene, REMOTE.id);
});

it("改回来只退数据库带来的那一份：终端 30 分钟前变过状态，就停在 30 分钟前，不退到 61 分钟前的记录", async () => {
  const scene = await startUnreachable({ terminalPatch: { status_ms: NOW - 30 * MIN } });
  expect(shown(scene, REMOTE.id)).toEqual(FROM_STORE);
  scene.core.machines = [BOX];
  await runFor(scene, 3 * ONE_ROUND_MS);
  expect(shown(scene, REMOTE.id)).toEqual(stalledSince(NOW - 30 * MIN));
  expect(lastPushed(scene, REMOTE.id)).toEqual(stalledSince(NOW - 30 * MIN));
});

it("远端连着，但连着三轮读超时，先用了数据库里的时间；后来读到了，一样改回记录的时间", async () => {
  const answers: { real?: LagScene["core"]["respond"] } = {};
  const scene = await startRecordScene({
    conversations: { [REMOTE.address]: { filePath: newFile(timed(RECORD_MS), RECORD_MS), storedAtMs: STORED_MS } },
    beforeStart: (core) => {
      answers.real = core.respond;
      core.respond = () => fakeHcExecResult({ timedOut: true, code: null });
    },
  });
  await runFor(scene, 2 * ONE_ROUND_MS);
  expect(shown(scene, REMOTE.id)).toEqual(FROM_STORE);
  scene.core.respond = answers.real ?? scene.core.respond;
  await runFor(scene, 2 * ONE_ROUND_MS);
  await expectBackToRecord(scene, REMOTE.id);
});

it("本机文件连着三轮读的时候出错，先用了数据库里的时间；后来读到了，一样改回记录的时间", async () => {
  const filePath = `${makeTempDir()}/conversation.jsonl`;
  mkdirSync(filePath);
  const scene = await startRecordScene({ conversations: { t1: { filePath, storedAtMs: STORED_MS } } });
  await runFor(scene, 2 * ONE_ROUND_MS);
  expect(shown(scene, "m1:t1")).toEqual(FROM_STORE);
  rmSync(filePath, { recursive: true });
  append(filePath, timed(RECORD_MS), RECORD_MS);
  await runFor(scene, 2 * ONE_ROUND_MS);
  await expectBackToRecord(scene, "m1:t1");
});

/** 看板起来时对话文件还不存在，当轮用了数据库里的时间。 */
async function startWithoutFile({ address }: Place): Promise<{ readonly scene: LagScene; readonly filePath: string }> {
  const filePath = `${makeTempDir()}/conversation.jsonl`;
  const scene = await startRecordScene({ conversations: { [address]: { filePath, storedAtMs: STORED_MS } } });
  return { scene, filePath };
}

it.each(PLACES)("$where：看板起来时对话文件还不存在，先用数据库里的时间；文件有了、记录更早，改回记录的时间", async (place) => {
  const { scene, filePath } = await startWithoutFile(place);
  expect(shown(scene, place.id)).toEqual(FROM_STORE);
  append(filePath, timed(RECORD_MS), RECORD_MS);
  await runFor(scene, 2 * ONE_ROUND_MS);
  await expectBackToRecord(scene, place.id);
});

/** 看板起来以后真看到的动静。 */
const SIGNALS: readonly { readonly what: string; readonly happen: (scene: LagScene, place: Place) => void }[] = [
  { what: "状态变了", happen: ({ core }, { address }) => { core.setStatus(address, DONE); } },
  {
    what: "标题变了",
    happen: ({ core }, { address }) => {
      core.terminals = core.terminals.map((t) => (t.address === address ? { ...t, title: "Next step" } : t));
      core.resync();
    },
  },
  { what: "有新消息", happen: ({ board }, { id }) => { board.notifyConversationUpdated(AgentIdSchema.parse(id), 1); } },
];

it.each(PLACES.flatMap((place) => SIGNALS.map((signal) => ({ ...place, ...signal }))))(
  "$where：看板起来以后真看到过动静（$what），再读到更早的记录，不往回退",
  async (place) => {
    const { scene, filePath } = await startWithoutFile(place);
    await runFor(scene, ONE_ROUND_MS);
    expect(shown(scene, place.id)).toEqual(FROM_STORE);
    const movedAtMs = Date.now();
    place.happen(scene, place);
    await settle();
    await runFor(scene, ONE_ROUND_MS);
    expect(shown(scene, place.id).lastActivityAt).toBe(iso(movedAtMs));
    append(filePath, timed(RECORD_MS), RECORD_MS);
    await runFor(scene, 3 * ONE_ROUND_MS);
    expect(shown(scene, place.id).lastActivityAt).toBe(iso(movedAtMs));
    expect(pushedTimes(scene, place.id), "没推过更早的").not.toContain(iso(RECORD_MS));
  },
);

it("远端一直连不上：每一轮都是数据库里的时间，不来回跳", async () => {
  const scene = await startUnreachable();
  const seen = [shown(scene, REMOTE.id)];
  for (let round = 1; round <= 5; round += 1) {
    await resync(scene);
    seen.push(shown(scene, REMOTE.id));
  }
  expect(seen).toEqual(Array(6).fill(FROM_STORE));
  expect(pushedTimes(scene, REMOTE.id)).toEqual([iso(STORED_MS)]);
  expect(scene.core.reads).toEqual([]);
});
