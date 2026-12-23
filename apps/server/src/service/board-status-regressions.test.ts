import {
  AgentIdSchema,
  deriveRemoteProjectId,
  type Segment3BoardEvent,
} from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type {
  HerdrClientHandlers,
  HerdrClientPort,
  HerdrMachineView,
  HerdrTerminal,
} from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createBoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";

class SimpleHerdrClient implements HerdrClientPort {
  handlers: HerdrClientHandlers | null = null;
  machines: HerdrMachineView[] = [];
  terminals: HerdrTerminal[] = [];
  async start(handlers: HerdrClientHandlers): Promise<void> {
    this.handlers = handlers;
    await handlers.onSnapshot({ source: "initial", seq: 1, terminals: this.terminals, machines: this.machines });
  }
  listTerminals() {
    return Promise.resolve({ terminals: this.terminals, hidden_finished: 0, machines: this.machines });
  }
  listMachines() {
    return Promise.resolve(this.machines);
  }
  execOnMachine() {
    return Promise.resolve(fakeHcExecResult({ ms: 5 }));
  }
  isConnected(): boolean {
    return true;
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

function makeTerminal(overrides: Partial<HerdrTerminal>): HerdrTerminal {
  return {
    address: "t1",
    name: "claude-1",
    parent: null,
    labels: {},
    argv: ["claude"],
    cwd: "/repo/demo",
    state: "live",
    created_ms: Date.parse("2026-12-06T10:00:00.000Z"),
    title: "",
    turn: 1,
    reported: true,
    status: { state: "done", app: "claude-code", msg: "Turn 1 done" },
    status_ms: Date.parse("2026-12-06T10:00:00.000Z"),
    foreground: null,
    ...overrides,
  };
}

function makeRepoResolver(): ProjectResolverPort {
  const repoId = deriveRemoteProjectId("git@github.com:org/demo.git");
  if (repoId === null) throw new Error("invalid repo url");
  return {
    resolveProject: () => Promise.resolve({ kind: "remote_repo", id: repoId, machineCode: null, name: "demo" }),
    lookupRemoteRepo: (projectId) => Promise.resolve(projectId === repoId ? "github.com/org/demo" : null),
    clearCache(): void {
      // no-op
    },
  };
}

it("keeps markRead statusSince stable across unrelated events (review #4)", async () => {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  let nowMs = Date.parse("2026-12-06T10:00:00.000Z");
  const herdr = new SimpleHerdrClient();
  herdr.terminals = [makeTerminal({ status_ms: nowMs })];
  const svc = createBoardService({
    herdrClient: herdr,
    projectResolver: makeRepoResolver(),
    store,
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 24, now: () => new Date(nowMs) }),
    logger: createNoopLogger(),
    activityThrottleMs: 100,
    crashedAgentRetentionHours: 24,
    machinePollIntervalMs: 60_000,
    now: () => new Date(nowMs),
  });
  await svc.start();

  nowMs = Date.parse("2026-12-06T10:15:00.000Z");
  svc.markAgentRead(AgentIdSchema.parse("m1:t1"));
  expect(svc.listAgents({ kind: "owner" }).projects[0]?.agents[0]?.statusSince).toBe("2026-12-06T10:15:00.000Z");

  const seqAfterRead = store.getEventRetentionBounds().latestSeq;
  await herdr.handlers?.onEvent({ seq: 2, type: "title", terminal: "t1", data: { title: "New title" } });
  expect(svc.listAgents({ kind: "owner" }).projects[0]?.agents[0]?.statusSince).toBe("2026-12-06T10:15:00.000Z");
  expect(store.getEventRetentionBounds().latestSeq).toBe(seqAfterRead);

  await svc.stop();
  store.close();
});

it("suppresses false idle on working->done and pre-exit status:null sequences (review #4)", async () => {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  let nowMs = Date.parse("2026-12-06T10:00:00.000Z");
  const herdr = new SimpleHerdrClient();
  herdr.terminals = [makeTerminal({ status_ms: nowMs })];
  const svc = createBoardService({
    herdrClient: herdr,
    projectResolver: makeRepoResolver(),
    store,
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 24, now: () => new Date(nowMs) }),
    logger: createNoopLogger(),
    activityThrottleMs: 100,
    crashedAgentRetentionHours: 24,
    machinePollIntervalMs: 60_000,
    now: () => new Date(nowMs),
  });
  await svc.start();
  svc.markAgentRead(AgentIdSchema.parse("m1:t1"));

  nowMs += 60_000;
  await herdr.handlers?.onEvent({ seq: 3, type: "status", terminal: "t1", data: { status: { state: "working", app: "claude-code" }, reported: true, status_ms: nowMs } });
  const seqBeforeDone = store.getEventRetentionBounds().latestSeq;
  nowMs += 5000;
  await herdr.handlers?.onEvent({ seq: 4, type: "status", terminal: "t1", data: { status: { state: "done", app: "claude-code" }, reported: true, status_ms: nowMs } });
  await herdr.handlers?.onEvent({ seq: 5, type: "turn", terminal: "t1", data: { turn: 2, state: "done" } });

  const doneEvents: readonly Segment3BoardEvent[] = store.listBoardEventsAfter(seqBeforeDone);
  expect(doneEvents.filter((ev) => ev.kind === "agent_upserted").map((ev) => ev.agent.status)).toEqual(["new_reply"]);

  const seqBeforeExit = store.getEventRetentionBounds().latestSeq;
  await herdr.handlers?.onEvent({ seq: 6, type: "status", terminal: "t1", data: { status: null, reported: true, status_ms: nowMs + 1000 } });
  await herdr.handlers?.onEvent({ seq: 7, type: "finished", terminal: "t1", data: { exit_code: 0, signal: null, reason: "exited", finished_ms: nowMs + 1001 } });
  expect(store.listBoardEventsAfter(seqBeforeExit).map((ev) => ev.kind)).toEqual(["agent_removed"]);

  await svc.stop();
  store.close();
});

it("prunes removed remote terminals on fast full list while preserving them on slow snapshots (review #3)", async () => {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const herdr = new SimpleHerdrClient();
  const remote: HerdrMachineView = {
    name: "box",
    target: "ssh-box",
    id: "uuid-box-prune",
    host: "box-host",
    session: "default",
    version: "0.1.23",
    state: "connected",
  };
  herdr.machines = [remote];
  herdr.terminals = [makeTerminal({ address: "box/t1", name: "remote-1", cwd: "/srv/demo" })];
  const svc = createBoardService({
    herdrClient: herdr,
    projectResolver: makeRepoResolver(),
    store,
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 24 }),
    logger: createNoopLogger(),
    activityThrottleMs: 100,
    crashedAgentRetentionHours: 24,
    machinePollIntervalMs: 60_000,
  });
  await svc.start();
  expect(svc.listAgents({ kind: "owner" }).projects[0]?.agents.map((a) => a.id)).toEqual(["m2:t1"]);

  await herdr.handlers?.onSnapshot({ source: "reconnect", seq: 2, terminals: [], machines: [remote], listDurationMs: 3100 });
  expect(svc.listAgents({ kind: "owner" }).projects[0]?.agents.map((a) => a.id)).toEqual(["m2:t1"]);

  await herdr.handlers?.onSnapshot({ source: "reconnect", seq: 3, terminals: [], machines: [remote], listDurationMs: 45 });
  expect(svc.listAgents({ kind: "owner" }).projects).toHaveLength(0);

  await svc.stop();
  store.close();
});

it("accepts turn(state:null), keeps status-clear grace window across turn, and avoids false idle on crash (review2 #2)", async () => {
  vi.useFakeTimers();
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const nowMs = Date.parse("2026-12-06T10:00:00.000Z");
  const herdr = new SimpleHerdrClient();
  herdr.terminals = [
    makeTerminal({ address: "t1", turn: 0, status: { state: "working", app: "claude-code" }, status_ms: nowMs }),
    makeTerminal({ address: "t2", turn: 0, status: { state: "working", app: "claude-code" }, status_ms: nowMs }),
  ];
  const svc = createBoardService({
    herdrClient: herdr,
    projectResolver: makeRepoResolver(),
    store,
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 24, now: () => new Date(nowMs) }),
    logger: createNoopLogger(),
    activityThrottleMs: 100,
    crashedAgentRetentionHours: 24,
    machinePollIntervalMs: 60_000,
    now: () => new Date(nowMs),
  });
  try {
    await svc.start();
    const seqBeforeCrash = store.getEventRetentionBounds().latestSeq;
    await herdr.handlers?.onEvent({ seq: 3, type: "status", terminal: "t1", data: { status: null, reported: true, status_ms: nowMs + 10 } });
    await herdr.handlers?.onEvent({ seq: 4, type: "turn", terminal: "t1", data: { state: null, turn: 1 } });
    await herdr.handlers?.onEvent({ seq: 5, type: "finished", terminal: "t1", data: { exit_code: 1, signal: null, reason: "exited", finished_ms: nowMs + 11 } });

    const crashEvents = store
      .listBoardEventsAfter(seqBeforeCrash)
      .filter((ev) => ev.kind === "agent_upserted")
      .filter((ev) => ev.agent.id === "m1:t1");
    expect(crashEvents.map((ev) => `${ev.agent.status}:turn${String(ev.agent.turnSeq)}`)).toEqual(["error:turn1"]);

    const seqBeforeClear = store.getEventRetentionBounds().latestSeq;
    await herdr.handlers?.onEvent({ seq: 6, type: "status", terminal: "t2", data: { status: null, reported: true, status_ms: nowMs + 20 } });
    await herdr.handlers?.onEvent({ seq: 7, type: "turn", terminal: "t2", data: { state: null, turn: 1 } });
    expect(store.listBoardEventsAfter(seqBeforeClear)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(600);
    expect(store.listBoardEventsAfter(seqBeforeClear)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(450);
    const liveIdleEvents = store
      .listBoardEventsAfter(seqBeforeClear)
      .filter((ev) => ev.kind === "agent_upserted")
      .filter((ev) => ev.agent.id === "m1:t2");
    expect(liveIdleEvents.map((ev) => `${ev.agent.status}:turn${String(ev.agent.turnSeq)}`)).toEqual(["unreported:turn1"]);
  } finally {
    await svc.stop();
    store.close();
    vi.useRealTimers();
  }
});
