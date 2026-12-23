// #1356 读对话的两个尾巴：第一次读完以后页面才连回来续传，补发要带动静时间和停住；找文件超时或连不上时照库里存的会话读。
import { AgentIdSchema, ConversationSessionIdSchema, deriveLocalProjectId, type AgentSummary, type Segment5BoardEvent } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { SessionLocateResult } from "../adapters/conversation-types.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { MIN, NOW, iso } from "./board-activity-1124-test-fixture.ts";
import {
  BOX, LagCore, POLL_MS, createLagScene, cwdOf, listed, makeTempDir, runFor, settle, startScene, stopScenes, useFakeClock, worker, writeRecord,
  type LagScene,
} from "./board-queue-lag-test-fixture.ts";
import { createBoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";

const stops: (() => Promise<void>)[] = [];
beforeEach(useFakeClock);
afterEach(async () => {
  while (stops.length > 0) await stops.pop()?.();
  await stopScenes();
});

/** 从 `afterSeq` 起续传，收下补发的那一批就断开。 */
async function resume(scene: LagScene, afterSeq: number): Promise<readonly Segment5BoardEvent[]> {
  const frames: Segment5BoardEvent[] = [];
  const abort = new AbortController();
  const reading = (async () => {
    for await (const event of scene.board.subscribeEvents(afterSeq, abort.signal)) frames.push(event);
  })();
  await settle();
  abort.abort();
  await reading;
  expect(frames.some((e) => e.kind === "snapshot"), "走的是续传，不是整份快照").toBe(false);
  return frames;
}

/** 一个 40 分钟没动的 AI，对话还卡着没读到。 */
async function unreadScene(): Promise<LagScene> {
  const file = `${makeTempDir()}/t1.jsonl`;
  writeRecord(file, NOW - 40 * MIN);
  const scene = createLagScene({
    core: new LagCore([], [worker("t1", { status_ms: NOW - 180 * MIN })]), files: new Map([[cwdOf("t1"), file]]),
  });
  scene.locateGate.shut(cwdOf("t1"));
  startScene(scene);
  await runFor(scene, 2_000);
  return scene;
}

it("第一次读完以后页面才连回来续传：补发里要有动静时间和停住，不然真停住的也标不出来", async () => {
  const scene = await unreadScene();
  scene.locateGate.openAll();
  await runFor(scene, POLL_MS + 1_000);
  const current = listed(scene, "m1:t1");
  expect(current).toMatchObject({ lastActivityAt: iso(NOW - 40 * MIN), anomaly: { kind: "stalled" } });
  let onPage: AgentSummary | undefined;
  for (const event of await resume(scene, 0)) {
    if (event.kind === "agent_upserted" && event.agent.id === "m1:t1") onPage = event.agent;
    if (event.kind === "agent_activity" && event.agentId === "m1:t1" && onPage !== undefined) {
      const { activity, lastActivityAt, waitingOn, anomaly } = event;
      onPage = { ...onPage, activity, ...(lastActivityAt !== undefined ? { lastActivityAt } : {}), waitingOn: waitingOn ?? null, anomaly: anomaly ?? null };
    }
  }
  expect(onPage?.lastActivityAt).toBe(iso(NOW - 40 * MIN));
  expect(onPage).toEqual(current);
});

it("还没读到第一次就连回来续传：补发照样不带动静时间，也不标停住", async () => {
  const scene = await unreadScene();
  const about: Pick<AgentSummary, "lastActivityAt" | "anomaly">[] = [];
  for (const event of await resume(scene, 0)) {
    if (event.kind === "agent_upserted" && event.agent.id === "m1:t1") about.push(event.agent);
    if (event.kind === "agent_activity" && event.agentId === "m1:t1") about.push(event);
  }
  expect(about.length).toBeGreaterThanOrEqual(2);
  for (const sent of about) {
    expect(sent).not.toHaveProperty("lastActivityAt");
    expect(sent.anomaly ?? null).toBeNull();
  }
});

it.each<{ readonly how: string; readonly answer: SessionLocateResult }>([
  { how: "超时", answer: { kind: "temporarily_unavailable", scope: "remote", reason: "remote_exec_timeout" } },
  { how: "连不上", answer: { kind: "unreachable" } },
])("找文件一直$how、库里有会话、文件读得到：没轮到问的也照库里的路径读，不误标停住，不多发命令", async ({ answer }) => {
  const ids = [1, 2, 3, 4].map((i) => AgentIdSchema.parse(`m2:t${String(i)}`));
  const core = new LagCore([BOX], [1, 2, 3, 4].map((i) => worker(`box/t${String(i)}`, { status_ms: NOW - 180 * MIN })));
  // 一个文件占输入的两行，问几个就答几个：只有一部分 AI 被读到时，也是一次成功的读。
  core.respond = ({ inputBase64 = "" }) => {
    const asked = Buffer.from(inputBase64, "base64").toString("utf8").trimEnd().split("\n").length / 2;
    const tail = Buffer.from(`${JSON.stringify({ type: "assistant", timestamp: iso(NOW - MIN) })}\n`).toString("base64");
    return fakeHcExecResult({ stdout: `${`OK 1:1 10 ${String(NOW - MIN)} =${tail}\n`.repeat(asked)}END\n` });
  };
  let lookups = 0;
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  for (const agentId of ids) {
    store.upsertConversationSession({
      agentId, sessionId: ConversationSessionIdSchema.parse(`s-${agentId.slice(3)}`), provider: "claude_code",
      filePath: `/work/${agentId}.jsonl`, fullFilePath: null, nowIso: iso(NOW - 60 * MIN), markCurrent: true, recordActivity: true,
    });
  }
  const board = createBoardService({
    herdrClient: core, store, logger: createNoopLogger(),
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 500, retentionMaxHours: 24 }),
    projectResolver: {
      resolveProject: ({ machineCode }) => Promise.resolve({ kind: "local", id: deriveLocalProjectId(machineCode, "/work"), machineCode, name: "work" }),
      lookupRemoteRepo: () => Promise.resolve(null), clearCache: () => undefined,
    },
    sessionLocator: { locate: () => { lookups += 1; return Promise.resolve(answer); } },
    activityThrottleMs: 0, crashedAgentRetentionHours: 24, machinePollIntervalMs: POLL_MS,
  });
  stops.push(async () => { await board.stop(); store.close(); });
  const listAll = () => board.listAgents({ kind: "owner" }).projects.flatMap((p) => p.agents);
  await board.start();
  await settle();
  for (let round = 1; round <= 4; round += 1) {
    await board.pollMachinesOnce();
    await settle();
    expect(listAll().filter((a) => a.anomaly?.kind === "stalled").map((a) => a.id), `第 ${String(round)} 轮谁也不许闪过停住`).toEqual([]);
  }
  const agents = listAll();
  expect(agents.map((a) => a.id).sort()).toEqual(ids);
  for (const agent of agents) expect(agent).toMatchObject({ status: "working", lastActivityAt: iso(NOW - MIN), anomaly: null });
  expect(lookups, "启动那轮加 4 轮，一轮只问一个").toBe(5);
  expect(core.reads.length, "一轮最多读一次").toBeLessThanOrEqual(5);
  expect(core.reads.length, "按库里的路径读过").toBeGreaterThanOrEqual(1);
});
