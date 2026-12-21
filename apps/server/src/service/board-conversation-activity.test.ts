import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  AgentIdSchema,
  ConversationSessionIdSchema,
  deriveLocalProjectId,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { MIN, NOW, SceneCore, field, iso, terminal } from "./board-activity-1124-test-fixture.ts";
import { extractLastRecordTimestampFromTail } from "./board-conversation-activity.ts";
import { createBoardService, type BoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";

const HOUR = 60 * MIN;
const AGY_ARGV = ["agy-swap", "run", "3", "--no-failover", "--", "--model", "gemini-helium-high"] as const;

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function makeAgyWorkingTerminal(address: string, cwd: string): HerdrTerminal {
  return terminal(address, {
    name: `lead-${address}`,
    argv: [...AGY_ARGV],
    cwd,
    pid: process.pid,
    created_ms: NOW - 19 * HOUR,
    status_ms: NOW - 18 * HOUR,
    status: { state: "working", app: "agy" },
    foreground: { pid: process.pid, name: "agy-swap", argv: [...AGY_ARGV], cwd },
  });
}

function appendAgyStep(filePath: string, stepIndex: number, atMs: number): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const line = JSON.stringify({
    step_index: stepIndex,
    type: "PLANNER_RESPONSE",
    source: "MODEL",
    status: "DONE",
    created_at: iso(atMs),
    content: `step ${String(stepIndex)}`,
  });
  appendFileSync(filePath, `${line}\n`);
  utimesSync(filePath, atMs / 1_000, atMs / 1_000);
}

function createTestBoard(params: {
  readonly core: SceneCore;
  readonly sessionLocator?: SessionLocatorPort;
}): { readonly board: BoardService; readonly store: ReturnType<typeof createSqliteStore> } {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createNoopLogger();
  const now = () => new Date(params.core.clock.nowMs);
  const eventBus = createBoardEventBus({
    store,
    retentionMaxEvents: 500,
    retentionMaxHours: 24,
    now,
  });
  const board = createBoardService({
    herdrClient: params.core.client,
    projectResolver: {
      resolveProject: (input) =>
        Promise.resolve({
          kind: "local",
          id: deriveLocalProjectId(input.machineCode, input.cwd),
          machineCode: input.machineCode,
          name: "orca-board",
        }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    store,
    eventBus,
    logger,
    activityThrottleMs: 0,
    crashedAgentRetentionHours: 24,
    machinePollIntervalMs: 60_000,
    ...(params.sessionLocator !== undefined ? { sessionLocator: params.sessionLocator } : {}),
    now,
  });
  cleanups.push(async () => {
    await board.stop();
    store.close();
  });
  return { board, store };
}

it("#1153 unit: agy working 18h with continuously updated conversation record is never marked stalled, even via pollMachinesOnce alone", async () => {
  const root = mkdtempSync(join(tmpdir(), "orca-conv-act-1153-"));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  const cwd = "/work/orca-board/t1";
  const transcriptFile = join(root, "brain", "sess-t1", ".system_generated", "logs", "transcript.jsonl");
  appendAgyStep(transcriptFile, 1, NOW - 40 * MIN);
  appendAgyStep(transcriptFile, 2, NOW - 25 * MIN);

  const locator: SessionLocatorPort = {
    locate: (target) =>
      Promise.resolve(
        target.cwd === cwd
          ? {
              kind: "located",
              session: {
                provider: "agy",
                sessionId: ConversationSessionIdSchema.parse("sess-t1"),
                filePath: transcriptFile,
                fullFilePath: null,
                fileExists: true,
              },
            }
          : { kind: "empty" },
      ),
  };

  const core = new SceneCore([makeAgyWorkingTerminal("t1", cwd)]);
  core.clock.nowMs = NOW - 24 * MIN;
  const { board } = createTestBoard({ core, sessionLocator: locator });
  await board.start();

  const initial = board.listAgents({ kind: "owner" }).projects[0]?.agents[0];
  expect(initial?.status).toBe("working");
  expect(initial?.statusSince).toBe(iso(NOW - 18 * HOUR));
  expect(initial?.lastActivityAt).toBe(iso(NOW - 25 * MIN));
  expect(initial?.anomaly ?? null).toBeNull();

  // Subscribe to SSE to verify steady-state pollMachinesOnce pushes fresh lastActivityAt without reconnects
  const ac = new AbortController();
  const events: Segment5BoardEvent[] = [];
  const streamDone = (async () => {
    for await (const ev of board.subscribeEvents(undefined, ac.signal)) {
      events.push(ev);
    }
  })();
  cleanups.push(async () => {
    ac.abort();
    await streamDone;
  });

  core.clock.nowMs = NOW - 10 * MIN;
  appendAgyStep(transcriptFile, 3, NOW - 10 * MIN);
  await board.pollMachinesOnce();

  core.clock.nowMs = NOW;
  appendAgyStep(transcriptFile, 4, NOW - 2 * MIN);
  await board.pollMachinesOnce();

  const updated = board.listAgents({ kind: "owner" }).projects[0]?.agents[0];
  expect(updated?.status).toBe("working");
  expect(updated?.statusSince).toBe(iso(NOW - 18 * HOUR));
  expect(updated?.lastActivityAt).toBe(iso(NOW - 2 * MIN));
  expect(updated?.anomaly ?? null).toBeNull();
  expect(
    events.some((ev) => ev.kind === "agent_activity" && ev.lastActivityAt === iso(NOW - 2 * MIN) && ev.anomaly === null),
  ).toBe(true);
});

it("#1153 unit: negative protection marks agy working 18h as stalled when conversation record is stale (40m ago) or unlocated", async () => {
  const root = mkdtempSync(join(tmpdir(), "orca-conv-stale-1153-"));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  const staleCwd = "/work/orca-board/t2";
  const missingCwd = "/work/orca-board/t3";
  const staleFile = join(root, "brain", "sess-t2", ".system_generated", "logs", "transcript.jsonl");
  appendAgyStep(staleFile, 1, NOW - 40 * MIN);

  const locator: SessionLocatorPort = {
    locate: (target) =>
      Promise.resolve(
        target.cwd === staleCwd
          ? {
              kind: "located",
              session: {
                provider: "agy",
                sessionId: ConversationSessionIdSchema.parse("sess-t2"),
                filePath: staleFile,
                fullFilePath: null,
                fileExists: true,
              },
            }
          : { kind: "empty" },
      ),
  };

  const core = new SceneCore([
    makeAgyWorkingTerminal("t2", staleCwd),
    makeAgyWorkingTerminal("t3", missingCwd),
  ]);
  core.clock.nowMs = NOW;
  const { board, store } = createTestBoard({ core, sessionLocator: locator });
  store.upsertConversationSession({
    agentId: AgentIdSchema.parse("m1:t2"),
    sessionId: ConversationSessionIdSchema.parse("sess-t2"),
    provider: "agy",
    filePath: staleFile,
    fullFilePath: null,
    nowIso: iso(NOW - 40 * MIN),
    markCurrent: true,
    recordActivity: true,
  });
  await board.start();

  const agents = board.listAgents({ kind: "owner" }).projects.flatMap((p) => p.agents);
  const t2 = agents.find((a) => a.terminalId === "m1:t2");
  const t3 = agents.find((a) => a.terminalId === "m1:t3");

  expect(t2?.lastActivityAt).toBe(iso(NOW - 40 * MIN));
  expect([field(t2?.anomaly, "kind"), field(t2?.anomaly, "since")]).toEqual(["stalled", iso(NOW - 40 * MIN)]);

  expect(t3?.lastActivityAt).toBe(iso(NOW - 18 * HOUR));
  expect([field(t3?.anomaly, "kind"), field(t3?.anomaly, "since")]).toEqual(["stalled", iso(NOW - 18 * HOUR)]);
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

it("#1153 unit: side terminals with numeric tab index in where label display meaningful terminal name or purpose", async () => {
  const core = new SceneCore([
    terminal("t5", {
      name: "wk-coding-queue",
      cwd: "/work/orca-board/t5",
      created_ms: NOW - 3 * HOUR,
      status_ms: NOW - 6 * MIN,
      labels: { where: "orca-board / 4" },
      status: { state: "idle", app: "claude" },
    }),
    terminal("t6", {
      name: "wk-ci-watch",
      cwd: "/work/orca-board/t6",
      created_ms: NOW - 3 * HOUR,
      status_ms: NOW - 8 * MIN,
      labels: { where: "orca-board / 18", purpose: "ticket" },
      status: { state: "idle", app: "claude" },
    }),
    terminal("t7", {
      name: null,
      cwd: "/work/orca-board/t7",
      created_ms: NOW - 3 * HOUR,
      status_ms: NOW - 5 * MIN,
      labels: { where: "orca-board / 5", purpose: "ci-watch" },
      status: { state: "idle", app: "claude" },
    }),
  ]);
  core.clock.nowMs = NOW;
  const { board } = createTestBoard({ core });
  await board.start();

  const agents = board.listAgents({ kind: "owner" }).projects.flatMap((p) => p.agents);
  const byId = (tid: string) => agents.find((a) => a.terminalId === tid);
  expect(byId("m1:t5")?.name).toBe("wk-coding-queue");
  expect(byId("m1:t6")?.name).toBe("wk-ci-watch");
  expect(byId("m1:t7")?.name).toBe("ci-watch");
});
