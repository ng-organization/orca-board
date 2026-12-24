import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  AgentIdSchema, ConversationSessionIdSchema, LOCAL_MACHINE_CODE, deriveLocalProjectId, type Segment5BoardEvent,
} from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { createLocalFileSliceReader, type FileSliceReaderPort } from "../adapters/local-file-slice-reader.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { MIN, NOW, SceneCore, driveStallRounds, field, iso, terminal } from "./board-activity-1124-test-fixture.ts";
import { BoardConversationActivityProbe, extractLastRecordTimestampFromTail } from "./board-conversation-activity.ts";
import { createBoardService, type BoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";

const HOUR = 60 * MIN;
const FUTURE_ISO = "2099-01-01T00:00:00.000Z";
const AGY_ARGV = ["agy-swap", "run", "3", "--no-failover", "--", "--model", "gemini-helium-high"] as const;

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

function makeAgyWorkingTerminal(address: string, cwd: string): HerdrTerminal {
  return terminal(address, {
    name: `lead-${address}`, argv: [...AGY_ARGV], cwd, pid: process.pid,
    created_ms: NOW - 19 * HOUR, status_ms: NOW - 18 * HOUR,
    status: { state: "working", app: "agy" },
    foreground: { pid: process.pid, name: "agy-swap", argv: [...AGY_ARGV], cwd },
  });
}

function appendAgyStep(filePath: string, stepIndex: number, atMs: number, createdAtOverride?: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const line = JSON.stringify({
    step_index: stepIndex, type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE",
    created_at: createdAtOverride ?? iso(atMs), content: `step ${String(stepIndex)}`,
  });
  appendFileSync(filePath, `${line}\n`);
  utimesSync(filePath, atMs / 1_000, atMs / 1_000);
}

function makeSingleCwdLocator(cwd: string, sessionId: string, filePath: string): SessionLocatorPort {
  return {
    locate: (target) => Promise.resolve(
      target.cwd === cwd
        ? {
            kind: "located",
            session: {
              provider: "agy", sessionId: ConversationSessionIdSchema.parse(sessionId),
              filePath, fullFilePath: null, fileExists: true,
            },
          }
        : { kind: "empty" },
    ),
  };
}

/** #1356: agents are listed before their conversation is read; wait for the first round to land. */
const FIRST_ROUND = { timeout: 3_000, interval: 10 } as const;

/** 看板起来后接上定时判定；返回的看板已经启动、判过一轮。 */
async function startTestBoard(params: {
  readonly core: SceneCore;
  readonly sessionLocator?: SessionLocatorPort;
  readonly store?: ReturnType<typeof createSqliteStore>;
}): Promise<{ readonly board: BoardService }> {
  const store = params.store ?? createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const now = () => new Date(params.core.clock.nowMs);
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 500, retentionMaxHours: 24, now });
  const board = createBoardService({
    herdrClient: params.core.client,
    projectResolver: {
      resolveProject: (input) => Promise.resolve({
        kind: "local", id: deriveLocalProjectId(input.machineCode, input.cwd),
        machineCode: input.machineCode, name: "orca-board",
      }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    store, eventBus, logger: createNoopLogger(),
    activityThrottleMs: 0, crashedAgentRetentionHours: 24, machinePollIntervalMs: 60_000,
    ...(params.sessionLocator !== undefined ? { sessionLocator: params.sessionLocator } : {}),
    now,
  });
  cleanups.push(async () => { await board.stop(); store.close(); });
  await board.start();
  const orchestration = await loadOrchestrationConfig({ localOverrideToml: "\n" });
  const rounds = driveStallRounds({
    herdrClient: params.core.client, boardService: board, store,
    getOrchestration: () => Promise.resolve(orchestration), now,
  }, 25);
  cleanups.push(rounds.stop);
  await rounds.runRound();
  return { board };
}

it("#1153 unit: agy working 18h with continuously updated conversation record is never marked stalled, even via pollMachinesOnce alone", async () => {
  const root = makeTempDir("orca-conv-act-1153-");
  const cwd = "/work/orca-board/t1";
  const transcriptFile = join(root, "brain", "sess-t1", ".system_generated", "logs", "transcript.jsonl");
  appendAgyStep(transcriptFile, 1, NOW - 40 * MIN);
  appendAgyStep(transcriptFile, 2, NOW - 25 * MIN);

  const core = new SceneCore([makeAgyWorkingTerminal("t1", cwd)]);
  core.clock.nowMs = NOW - 24 * MIN;
  const { board } = await startTestBoard({ core, sessionLocator: makeSingleCwdLocator(cwd, "sess-t1", transcriptFile) });

  const agentNow = () => board.listAgents({ kind: "owner" }).projects[0]?.agents[0];
  expect([agentNow()?.status, agentNow()?.anomaly ?? null]).toEqual(["working", null]);
  await vi.waitFor(() => {
    const initial = agentNow();
    expect([initial?.status, initial?.statusSince, initial?.lastActivityAt, initial?.anomaly ?? null]).toEqual([
      "working", iso(NOW - 18 * HOUR), iso(NOW - 25 * MIN), null,
    ]);
  }, FIRST_ROUND);

  const ac = new AbortController();
  const events: Segment5BoardEvent[] = [];
  const streamDone = (async () => {
    for await (const ev of board.subscribeEvents(undefined, ac.signal)) events.push(ev);
  })();
  cleanups.push(async () => { ac.abort(); await streamDone; });

  core.clock.nowMs = NOW - 10 * MIN;
  appendAgyStep(transcriptFile, 3, NOW - 10 * MIN);
  await board.pollMachinesOnce();
  await vi.waitFor(() => { expect(agentNow()?.lastActivityAt).toBe(iso(NOW - 10 * MIN)); }, FIRST_ROUND);

  core.clock.nowMs = NOW;
  appendAgyStep(transcriptFile, 4, NOW - 2 * MIN);
  await board.pollMachinesOnce();

  await vi.waitFor(() => {
    const updated = agentNow();
    expect([updated?.status, updated?.statusSince, updated?.lastActivityAt, updated?.anomaly ?? null]).toEqual([
      "working", iso(NOW - 18 * HOUR), iso(NOW - 2 * MIN), null,
    ]);
    expect(
      events.some((ev) => ev.kind === "agent_activity" && ev.lastActivityAt === iso(NOW - 2 * MIN) && ev.anomaly === null),
    ).toBe(true);
  }, FIRST_ROUND);
});

it("#1153 unit: negative protection marks agy working 18h as stalled when conversation record is stale (40m ago) or unlocated", async () => {
  const root = makeTempDir("orca-conv-stale-1153-");
  const staleCwd = "/work/orca-board/t2";
  const staleFile = join(root, "brain", "sess-t2", ".system_generated", "logs", "transcript.jsonl");
  appendAgyStep(staleFile, 1, NOW - 40 * MIN);

  const core = new SceneCore([
    makeAgyWorkingTerminal("t2", staleCwd),
    makeAgyWorkingTerminal("t3", "/work/orca-board/t3"),
  ]);
  core.clock.nowMs = NOW;
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  store.upsertConversationSession({
    agentId: AgentIdSchema.parse("m1:t2"), sessionId: ConversationSessionIdSchema.parse("sess-t2"),
    provider: "agy", filePath: staleFile, fullFilePath: null,
    nowIso: iso(NOW - 40 * MIN), markCurrent: true, recordActivity: true,
  });
  const { board } = await startTestBoard({ core, store, sessionLocator: makeSingleCwdLocator(staleCwd, "sess-t2", staleFile) });

  await vi.waitFor(() => {
    const agents = board.listAgents({ kind: "owner" }).projects.flatMap((p) => p.agents);
    const t2 = agents.find((a) => a.terminalId === "m1:t2");
    const t3 = agents.find((a) => a.terminalId === "m1:t3");

    expect(t2?.lastActivityAt).toBe(iso(NOW - 40 * MIN));
    expect([field(t2?.anomaly, "kind"), field(t2?.anomaly, "since")]).toEqual(["stalled", iso(NOW - 40 * MIN)]);
    expect(t3?.lastActivityAt).toBe(iso(NOW - 18 * HOUR));
    expect([field(t3?.anomaly, "kind"), field(t3?.anomaly, "since")]).toEqual(["stalled", iso(NOW - 18 * HOUR)]);
  }, FIRST_ROUND);
});

it("#1153 unit: extractLastRecordTimestampFromTail extracts latest valid agy created_at or claude timestamp", () => {
  const tail = [
    "partial-cut-json",
    JSON.stringify({ type: "PLANNER_RESPONSE", created_at: iso(NOW - 15 * MIN) }),
    JSON.stringify({ type: "GENERIC", status: "DONE" }),
    JSON.stringify({ type: "assistant", timestamp: iso(NOW - 3 * MIN) }),
    "",
  ].join("\n");
  expect(extractLastRecordTimestampFromTail(tail, NOW)).toBe(iso(NOW - 3 * MIN));
  expect(extractLastRecordTimestampFromTail("not json\n{}\n", NOW)).toBeNull();
});

it("#1153 unit: future timestamps beyond 5s skew in tail JSONL created_at and SQLite storedIso are ignored and do not pin lastActivityAt", async () => {
  expect(extractLastRecordTimestampFromTail(JSON.stringify({ created_at: FUTURE_ISO }), NOW)).toBeNull();
  expect(extractLastRecordTimestampFromTail(JSON.stringify({ created_at: iso(NOW + 3_000) }), NOW)).toBe(iso(NOW));

  const root = makeTempDir("orca-conv-future-1153-");
  const cwd = "/work/orca-board/tfut";
  const transcriptFile = join(root, "brain", "sess-fut", ".system_generated", "logs", "transcript.jsonl");
  appendAgyStep(transcriptFile, 1, NOW - 40 * MIN);
  appendAgyStep(transcriptFile, 2, NOW - 40 * MIN, FUTURE_ISO);

  const core = new SceneCore([makeAgyWorkingTerminal("tfut", cwd)]);
  core.clock.nowMs = NOW;
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const futAgentId = AgentIdSchema.parse("m1:tfut");
  store.upsertConversationSession({
    agentId: futAgentId, sessionId: ConversationSessionIdSchema.parse("sess-fut"),
    provider: "agy", filePath: transcriptFile, fullFilePath: null,
    nowIso: FUTURE_ISO, markCurrent: true, recordActivity: true,
  });
  const { board } = await startTestBoard({ core, store, sessionLocator: makeSingleCwdLocator(cwd, "sess-fut", transcriptFile) });

  await vi.waitFor(() => {
    const agent = board.listAgents({ kind: "owner" }).projects[0]?.agents[0];
    expect(agent?.lastActivityAt).toBe(iso(NOW - 40 * MIN));
    expect([field(agent?.anomaly, "kind"), field(agent?.anomaly, "since")]).toEqual(["stalled", iso(NOW - 40 * MIN)]);
  }, FIRST_ROUND);

  const offlineProbe = new BoardConversationActivityProbe({ store, herdrClient: core.client, logger: createNoopLogger() });
  const disconnectedMachine = {
    machineCode: LOCAL_MACHINE_CODE, machineLabel: "Local", machineConnected: true, hcMachineName: null,
  };
  const failingProbe = new BoardConversationActivityProbe({
    store, herdrClient: core.client, logger: createNoopLogger(),
    localFileReader: {
      statFile: () => Promise.reject(new Error("io failed")),
      readRange: () => Promise.reject(new Error("io failed")),
      readTail: () => Promise.reject(new Error("io failed")),
    },
  });
  expect(await failingProbe.readLocal({
    agentId: futAgentId, provider: "agy", terminal: makeAgyWorkingTerminal("tfut", cwd), machineInfo: disconnectedMachine,
  }, () => NOW)).toEqual({ kind: "failed", lastActivityAt: null });
  offlineProbe.clear();
});

it("#1153 unit: BoardConversationActivityProbe.delete(agentId) evicts agent fileCache entries while preserving shared keys", async () => {
  const root = makeTempDir("orca-conv-cache-1153-");
  const transcriptFile = join(root, "shared-transcript.jsonl");
  appendAgyStep(transcriptFile, 1, NOW - 5 * MIN);

  const baseReader = createLocalFileSliceReader();
  let readTailCalls = 0;
  const countingReader: FileSliceReaderPort = {
    statFile: (p) => baseReader.statFile(p),
    readRange: (p, o, m) => baseReader.readRange(p, o, m),
    readTail: (p, m) => {
      readTailCalls += 1;
      return baseReader.readTail(p, m);
    },
  };
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  cleanups.push(() => { store.close(); });
  const core = new SceneCore([]);
  const probe = new BoardConversationActivityProbe({
    store, herdrClient: core.client, logger: createNoopLogger(), localFileReader: countingReader,
    sessionLocator: {
      locate: () => Promise.resolve({
        kind: "located",
        session: {
          provider: "agy", sessionId: ConversationSessionIdSchema.parse("sess-shared"),
          filePath: transcriptFile, fullFilePath: null, fileExists: true,
        },
      }),
    },
  });
  const machineInfo = { machineCode: LOCAL_MACHINE_CODE, machineLabel: "Local", machineConnected: true, hcMachineName: null };
  const agentA = AgentIdSchema.parse("m1:ta");
  const agentB = AgentIdSchema.parse("m1:tb");
  const runProbe = async (agentId: typeof agentA, addr: string) => {
    const target = { agentId, provider: "agy", terminal: makeAgyWorkingTerminal(addr, `/work/${addr}`), machineInfo } as const;
    return (await probe.readLocal(target, () => NOW)).lastActivityAt;
  };

  expect(await runProbe(agentA, "ta")).toBe(iso(NOW - 5 * MIN));
  expect(readTailCalls).toBe(1);
  await runProbe(agentA, "ta");
  expect(readTailCalls).toBe(1);

  probe.delete(agentA);
  await runProbe(agentA, "ta");
  expect(readTailCalls).toBe(2);

  await runProbe(agentB, "tb");
  expect(readTailCalls).toBe(2);
  probe.delete(agentA);
  await runProbe(agentB, "tb");
  expect(readTailCalls).toBe(2);

  probe.delete(agentB);
  await runProbe(agentB, "tb");
  expect(readTailCalls).toBe(3);
});

it("#1153 unit: side terminals with numeric tab index in where label display meaningful terminal name or purpose", async () => {
  const core = new SceneCore([
    terminal("t5", {
      name: "wk-coding-queue", cwd: "/work/orca-board/t5",
      created_ms: NOW - 3 * HOUR, status_ms: NOW - 6 * MIN,
      labels: { where: "orca-board / 4" }, status: { state: "idle", app: "claude" },
    }),
    terminal("t6", {
      name: "wk-ci-watch", cwd: "/work/orca-board/t6",
      created_ms: NOW - 3 * HOUR, status_ms: NOW - 8 * MIN,
      labels: { where: "orca-board / 18", purpose: "ticket" }, status: { state: "idle", app: "claude" },
    }),
    terminal("t7", {
      name: null, cwd: "/work/orca-board/t7",
      created_ms: NOW - 3 * HOUR, status_ms: NOW - 5 * MIN,
      labels: { where: "orca-board / 5", purpose: "ci-watch" }, status: { state: "idle", app: "claude" },
    }),
  ]);
  core.clock.nowMs = NOW;
  const { board } = await startTestBoard({ core });

  const agents = board.listAgents({ kind: "owner" }).projects.flatMap((p) => p.agents);
  const byId = (tid: string) => agents.find((a) => a.terminalId === tid);
  expect([byId("m1:t5")?.name, byId("m1:t6")?.name, byId("m1:t7")?.name]).toEqual([
    "wk-coding-queue", "wk-ci-watch", "ci-watch",
  ]);
});
