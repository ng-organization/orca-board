// #1426 末尾一轮带不回来的：下一轮排在前面先读，不会有人一直落空；一直没带回来也不算「读不到」。
// 读到过记录的对话，后面堆多少没有时间的内容，都不改认改动时间。
import { AgentIdSchema, ConversationSessionIdSchema, LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { createLocalFileSliceReader } from "../adapters/local-file-slice-reader.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { MIN, NOW, iso } from "./board-activity-1124-test-fixture.ts";
import { BoardConversationActivityProbe } from "./board-conversation-activity.ts";
import { LagCore, POLL_MS, runFor, useFakeClock, worker } from "./board-queue-lag-test-fixture.ts";
import {
  ONE_ROUND_MS, PLACES, append, newFile, pushedTimes, shown, stalledSince, startRecordScene, stopRecordScenes, timed, untimed,
} from "./board-record-activity-test-fixture.ts";

const RECORD_MS = NOW - 61 * MIN;

beforeEach(useFakeClock);
afterEach(stopRecordScenes);

it("远端 100 个 AI 每轮都有新记录、一轮装不下：谁也不会连着两轮落空", async () => {
  const names = [...Array(100).keys()].map((i) => `t${String(i + 1)}`);
  const files = names.map(() => newFile(untimed(20_000) + timed(RECORD_MS), RECORD_MS));
  const conversations = Object.fromEntries(names.map((name, i) => [`box/${name}`, { filePath: files[i] ?? "" }]));
  const scene = await startRecordScene({ conversations });
  const writtenAt: number[] = [];
  for (let round = 1; round <= 5; round += 1) {
    writtenAt.push(Date.now());
    for (const filePath of files) append(filePath, timed(Date.now()), Date.now());
    await runFor(scene, POLL_MS);
  }
  const oldestAllowed = iso(writtenAt[3] ?? 0);
  const behind = names.filter((name) => (shown(scene, `m2:${name}`).lastActivityAt ?? "") < oldestAllowed);
  expect(behind).toEqual([]);
});

it("看板刚起来，远端连着五轮都没带回末尾：一直算还没读到，不拿数据库里的时间，也不标停住", async () => {
  const scene = await startRecordScene({
    conversations: { "box/t1": { filePath: newFile(timed(RECORD_MS), RECORD_MS), storedAtMs: NOW - 30 * MIN } },
    beforeStart: (core) => { core.respond = () => fakeHcExecResult({ stdout: `OK 1:1 100 ${String(NOW)} -\nEND\n` }); },
  });
  await runFor(scene, 4 * ONE_ROUND_MS);
  expect(scene.core.reads.length).toBeGreaterThanOrEqual(5);
  expect(shown(scene, "m2:t1")).toEqual({ lastActivityAt: undefined, anomaly: null });
  scene.core.respond = () => fakeHcExecResult({ timedOut: true, code: null });
  await runFor(scene, ONE_ROUND_MS);
  expect(shown(scene, "m2:t1"), "接着失败一次，也不算连着三轮读不到").toEqual({ lastActivityAt: undefined, anomaly: null });
});

it.each(PLACES)("$where：读到过记录以后，又写了 80KB 没有时间的：还是认那条记录，不改认改动时间", async ({ address, id }) => {
  const filePath = newFile(timed(RECORD_MS), RECORD_MS);
  const scene = await startRecordScene({ conversations: { [address]: { filePath } } });
  append(filePath, untimed(80_000), Date.now());
  await runFor(scene, 3 * ONE_ROUND_MS);
  expect(shown(scene, id)).toEqual(stalledSince(RECORD_MS));
  expect(pushedTimes(scene, id)).toEqual([iso(RECORD_MS)]);
});

/** 前一条在 61 分钟前，最后一条写着 2099 年。 */
const farFutureFile = (): string =>
  newFile(timed(RECORD_MS, 4_000) + timed(Date.parse("2099-01-01T00:00:00.000Z"), 4_000), RECORD_MS);

it.each(PLACES)("$where：最后一条记录写着 2099 年：照前一条的时间显示、标停住", async ({ address, id }) => {
  const scene = await startRecordScene({ conversations: { [address]: { filePath: farFutureFile() } } });
  await runFor(scene, 4 * ONE_ROUND_MS);
  expect(shown(scene, id)).toEqual(stalledSince(RECORD_MS));
  expect(pushedTimes(scene, id)).toEqual([iso(RECORD_MS)]);
});

it("远端最后一条记录写着 2099 年、文件没变：后面几轮只问变没变，不重读内容", async () => {
  const scene = await startRecordScene({ conversations: { "box/t1": { filePath: farFutureFile() } } });
  const firstReads = scene.core.reads.length;
  await runFor(scene, 4 * ONE_ROUND_MS);
  const later = scene.core.reads.slice(firstReads).map((read) => read.stdoutBytes);
  expect(later.length).toBeGreaterThanOrEqual(4);
  expect(later.filter((bytes) => bytes >= 200), "后面几轮带回过内容的").toEqual([]);
});

it("本机最后一条记录写着 2099 年、文件没变：读五轮，内容只读第一轮那一次", async () => {
  const filePath = farFutureFile();
  const reader = createLocalFileSliceReader();
  let tailReads = 0;
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const probe = new BoardConversationActivityProbe({
    store, herdrClient: new LagCore([], []), logger: createNoopLogger(),
    localFileReader: { ...reader, readTail: (path, maxBytes) => { tailReads += 1; return reader.readTail(path, maxBytes); } },
    sessionLocator: {
      locate: ({ provider }) => Promise.resolve({
        kind: "located",
        session: { provider, sessionId: ConversationSessionIdSchema.parse("s1"), filePath, fullFilePath: null, fileExists: true },
      }),
    },
  });
  const target = {
    agentId: AgentIdSchema.parse("m1:t1"), provider: "claude_code", terminal: worker("t1"),
    machineInfo: { machineCode: LOCAL_MACHINE_CODE, machineLabel: "Local", machineConnected: true, hcMachineName: null },
  } as const;
  const times: (string | null)[] = [];
  for (let round = 0; round < 5; round += 1) {
    times.push((await probe.readLocal(target, () => NOW + round * POLL_MS)).lastActivityAt);
  }
  store.close();
  expect(times).toEqual(Array(5).fill(iso(RECORD_MS)));
  expect(tailReads).toBe(1);
});
