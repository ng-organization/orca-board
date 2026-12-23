// #1356 另一台机器没回音时：找对话文件这一轮就此打住，不挨个等到超时；下一轮换最久没找的先找。
// 批量读失败的日志写明是不是超时。
import { ConversationSessionIdSchema, deriveLocalProjectId } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { SessionLocateResult } from "../adapters/conversation-types.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { BOX, LagCore, POLL_MS, cwdOf, settle, stopScenes, useFakeClock, worker } from "./board-queue-lag-test-fixture.ts";
import { createBoardService, type BoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";

const ADDRESSES = ["box/t1", "box/t2", "box/t3"];
const TIMED_OUT: SessionLocateResult = { kind: "temporarily_unavailable", scope: "remote", reason: "remote_exec_timeout" };
const stops: (() => Promise<void>)[] = [];

beforeEach(useFakeClock);
afterEach(async () => {
  while (stops.length > 0) await stops.pop()?.();
  await stopScenes();
});

function remoteBoard(locate: (cwd: string) => SessionLocateResult) {
  const asked: string[] = [];
  const failures: unknown[] = [];
  const core = new LagCore([BOX], ADDRESSES.map((a) => worker(a)));
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const board: BoardService = createBoardService({
    herdrClient: core, store, eventBus: createBoardEventBus({ store, retentionMaxEvents: 500, retentionMaxHours: 24 }),
    logger: {
      ...createNoopLogger(),
      debug: (event, fields) => { if (event === "board_conversation_batch_failed") failures.push(fields?.["timedOut"]); },
    },
    projectResolver: {
      resolveProject: ({ machineCode }) => Promise.resolve({ kind: "local", id: deriveLocalProjectId(machineCode, "/work"), machineCode, name: "work" }),
      lookupRemoteRepo: () => Promise.resolve(null), clearCache: () => undefined,
    },
    sessionLocator: { locate: (target) => { asked.push(target.cwd); return Promise.resolve(locate(target.cwd)); } },
    activityThrottleMs: 0, crashedAgentRetentionHours: 24, machinePollIntervalMs: POLL_MS,
  });
  stops.push(async () => { await board.stop(); store.close(); });
  const round = async (): Promise<readonly string[]> => {
    const before = asked.length;
    await board.pollMachinesOnce();
    await settle();
    return asked.slice(before);
  };
  return { core, board, asked, failures, round };
}

it.each<{ readonly how: string; readonly answer: SessionLocateResult }>([
  { how: "连不上", answer: { kind: "unreachable" } }, { how: "超时", answer: TIMED_OUT },
])("找文件时机器$how：一轮只问一个，三轮把三个都问到", async ({ answer }) => {
  const { board, asked, round } = remoteBoard(() => answer);
  await board.start();
  await settle();
  const rounds = [[...asked], await round(), await round()];
  expect(rounds.map((r) => r.length)).toEqual([1, 1, 1]);
  expect(rounds.flat().sort()).toEqual(ADDRESSES.map(cwdOf));
});

it("机器有回音、只是没找到：一轮三个都问", async () => {
  const { board, asked } = remoteBoard(() => ({ kind: "empty" }));
  await board.start();
  await settle();
  expect([...asked].sort()).toEqual(ADDRESSES.map(cwdOf));
});

it("批量读失败的日志写明是不是超时", async () => {
  const { core, board, failures, round } = remoteBoard((cwd) => ({
    kind: "located",
    session: { provider: "claude_code", sessionId: ConversationSessionIdSchema.parse("s1"), filePath: `${cwd}.jsonl`, fullFilePath: null, fileExists: true },
  }));
  core.respond = () => fakeHcExecResult({ timedOut: true, code: null });
  await board.start();
  await settle();
  core.respond = () => fakeHcExecResult({ stdout: "garbage" });
  await round();
  expect(failures).toEqual([true, false]);
});
