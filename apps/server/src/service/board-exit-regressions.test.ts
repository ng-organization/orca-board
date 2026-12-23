import { deriveRemoteProjectId } from "@orca-board/contract";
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
import { classifyTerminalExit } from "./status-calculator.ts";

class StubHerdrClient implements HerdrClientPort {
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
    created_ms: Date.parse("2026-12-07T00:00:00.000Z"),
    title: "",
    turn: 1,
    reported: true,
    status: { state: "idle", app: "claude-code" },
    status_ms: Date.parse("2026-12-07T00:00:00.000Z"),
    foreground: null,
    ...overrides,
  };
}

function makeHarness(initialTerminals: HerdrTerminal[]) {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const clock = { nowMs: Date.parse("2026-12-07T00:00:00.000Z") };
  const herdr = new StubHerdrClient();
  herdr.terminals = initialTerminals;
  const repoId = deriveRemoteProjectId("git@github.com:org/demo.git");
  if (repoId === null) throw new Error("invalid repo url");
  const resolver: ProjectResolverPort = {
    resolveProject: () => Promise.resolve({ kind: "remote_repo", id: repoId, machineCode: null, name: "demo" }),
    lookupRemoteRepo: (projectId) => Promise.resolve(projectId === repoId ? "github.com/org/demo" : null),
    clearCache(): void {
      // no-op
    },
  };
  const svc = createBoardService({
    herdrClient: herdr,
    projectResolver: resolver,
    store,
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 200, retentionMaxHours: 24, now: () => new Date(clock.nowMs) }),
    logger: createNoopLogger(),
    activityThrottleMs: 100,
    crashedAgentRetentionHours: 24,
    machinePollIntervalMs: 60_000,
    now: () => new Date(clock.nowMs),
  });
  return { store, clock, herdr, svc };
}

it("classifies POSIX 128+signal shutdown codes (129/130/143) as normal while keeping fatal codes as crashed (#119)", () => {
  expect(classifyTerminalExit({ exit_code: 0, signal: null, reason: "exited" })).toBe("normal");
  expect(classifyTerminalExit({ exit_code: 129, signal: null, reason: "exited" })).toBe("normal");
  expect(classifyTerminalExit({ exit_code: 130, signal: null, reason: "exited" })).toBe("normal");
  expect(classifyTerminalExit({ exit_code: 143, signal: null, reason: "exited" })).toBe("normal");

  expect(classifyTerminalExit({ exit_code: 1, signal: null, reason: "exited" })).toBe("crashed");
  expect(classifyTerminalExit({ exit_code: 134, signal: null, reason: "exited" })).toBe("crashed");
  expect(classifyTerminalExit({ exit_code: 137, signal: null, reason: "exited" })).toBe("crashed");
  expect(classifyTerminalExit({ exit_code: 139, signal: null, reason: "exited" })).toBe("crashed");
  expect(classifyTerminalExit({ exit_code: 141, signal: null, reason: "exited" })).toBe("crashed");

  expect(classifyTerminalExit({ exit_code: 143, signal: 9, reason: "killed" })).toBe("crashed");
  expect(classifyTerminalExit({ exit_code: 1, signal: 15, reason: "signaled" })).toBe("normal");
});

it("suppresses false idle across Claude /exit 191-565ms status:null gap (#119)", async () => {
  vi.useFakeTimers();
  const { store, clock, herdr, svc } = makeHarness([makeTerminal({ address: "t1" })]);
  try {
    await svc.start();
    clock.nowMs += 1000;
    await herdr.handlers?.onEvent({
      seq: 2, type: "status", terminal: "t1",
      data: { status: { state: "working", app: "claude-code" }, reported: true, status_ms: clock.nowMs },
    });
    const seqAfterWorking = store.getEventRetentionBounds().latestSeq;

    clock.nowMs += 10;
    await herdr.handlers?.onEvent({ seq: 3, type: "status", terminal: "t1", data: { status: null, reported: true, status_ms: clock.nowMs } });
    await vi.advanceTimersByTimeAsync(565);
    clock.nowMs += 565;
    expect(store.listBoardEventsAfter(seqAfterWorking)).toHaveLength(0);

    await herdr.handlers?.onEvent({ seq: 4, type: "finished", terminal: "t1", data: { exit_code: 0, signal: null, reason: "exited", finished_ms: clock.nowMs } });
    expect(store.listBoardEventsAfter(seqAfterWorking).map((ev) => ev.kind)).toEqual(["agent_removed"]);
    expect(svc.listAgents({ kind: "owner" }).projects).toHaveLength(0);
  } finally {
    await svc.stop();
    store.close();
    vi.useRealTimers();
  }
});

it("treats Claude SIGTERM (status:null 369ms then exit_code=143) as normal exit and clears stale signal (#119)", async () => {
  vi.useFakeTimers();
  const { store, clock, herdr, svc } = makeHarness([
    makeTerminal({ address: "t1", status: { state: "done", app: "claude-code", msg: "Done" }, signal: 9 }),
    makeTerminal({ address: "t2", status: { state: "working", app: "claude-code" } }),
  ]);
  try {
    await svc.start();
    const seqBeforeTerm = store.getEventRetentionBounds().latestSeq;

    clock.nowMs += 500;
    await herdr.handlers?.onEvent({ seq: 2, type: "status", terminal: "t1", data: { status: null, reported: true, status_ms: clock.nowMs } });
    await vi.advanceTimersByTimeAsync(369);
    clock.nowMs += 369;
    expect(store.listBoardEventsAfter(seqBeforeTerm)).toHaveLength(0);

    await herdr.handlers?.onEvent({ seq: 3, type: "finished", terminal: "t1", data: { exit_code: 143, signal: null, reason: "exited", finished_ms: clock.nowMs } });
    expect(store.listBoardEventsAfter(seqBeforeTerm).map((ev) => ev.kind)).toEqual(["agent_removed"]);
    expect(store.getAgentRecord("m1:t1")).toBeNull();

    // SIGKILL via wrapper (exit_code=137, signal=null) must still record error
    await herdr.handlers?.onEvent({ seq: 4, type: "finished", terminal: "t2", data: { exit_code: 137, signal: null, reason: "exited", finished_ms: clock.nowMs } });
    expect(svc.listAgents({ kind: "owner" }).projects[0]?.agents[0]).toMatchObject({ id: "m1:t2", status: "error" });
  } finally {
    await svc.stop();
    store.close();
    vi.useRealTimers();
  }
});

it("preserves status-clear grace window across snapshots, avoids repeated-null starvation, and cleans up on stop (#119)", async () => {
  vi.useFakeTimers();
  const t1 = makeTerminal({ address: "t1", status: { state: "working", app: "claude-code" } });
  const t2 = makeTerminal({ address: "t2", status: { state: "working", app: "claude-code" } });
  const { store, clock, herdr, svc } = makeHarness([t1, t2]);
  try {
    await svc.start();
    const seqBefore = store.getEventRetentionBounds().latestSeq;

    // t1: snapshot arriving mid-grace must not flush premature idle
    await herdr.handlers?.onEvent({ seq: 2, type: "status", terminal: "t1", data: { status: null, reported: true, status_ms: clock.nowMs + 10 } });
    await vi.advanceTimersByTimeAsync(200);
    await herdr.handlers?.onSnapshot({ source: "reconnect", seq: 3, terminals: [{ ...t1, status: null, status_ms: clock.nowMs + 10 }, t2], machines: [] });
    await vi.advanceTimersByTimeAsync(300);
    expect(store.listBoardEventsAfter(seqBefore)).toHaveLength(0);
    await herdr.handlers?.onEvent({ seq: 4, type: "finished", terminal: "t1", data: { exit_code: 0, signal: null, reason: "exited", finished_ms: clock.nowMs + 510 } });
    expect(store.listBoardEventsAfter(seqBefore).map((ev) => ev.kind)).toEqual(["agent_removed"]);

    // t2: repeated status:null must not push out the original grace deadline forever
    const seqBeforeT2 = store.getEventRetentionBounds().latestSeq;
    await herdr.handlers?.onEvent({ seq: 5, type: "status", terminal: "t2", data: { status: null, reported: true, status_ms: clock.nowMs + 600 } });
    await vi.advanceTimersByTimeAsync(600);
    await herdr.handlers?.onEvent({ seq: 6, type: "status", terminal: "t2", data: { status: null, reported: true, status_ms: clock.nowMs + 1200 } });
    expect(store.listBoardEventsAfter(seqBeforeT2)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(450);
    const t2Events = store
      .listBoardEventsAfter(seqBeforeT2)
      .filter((ev) => ev.kind === "agent_upserted")
      .filter((ev) => ev.agent.id === "m1:t2");
    expect(t2Events.map((ev) => ev.agent.status)).toEqual(["unreported"]);
  } finally {
    await svc.stop();
    store.close();
    await vi.advanceTimersByTimeAsync(2000);
    vi.useRealTimers();
  }
});

it("settles cleanly after a 15ms cold-start blocked(auth) -> idle transition without getting stuck (#119)", async () => {
  vi.useFakeTimers();
  const { store, clock, herdr, svc } = makeHarness([]);
  try {
    await svc.start();
    await herdr.handlers?.onEvent({
      seq: 2, type: "created", terminal: "t9",
      data: makeTerminal({ address: "t9", name: "agy-1", argv: ["agy"], turn: 0, reported: false, status: null, status_ms: null }),
    });
    clock.nowMs += 100;
    await herdr.handlers?.onEvent({
      seq: 3, type: "status", terminal: "t9",
      data: { status: { state: "blocked", kind: "auth", app: "antigravity" }, reported: true, status_ms: clock.nowMs },
    });
    expect(svc.listAgents({ kind: "owner" }).projects[0]?.agents[0]).toMatchObject({ id: "m1:t9", status: "waiting", waitingKind: "login" });

    await vi.advanceTimersByTimeAsync(15);
    clock.nowMs += 15;
    await herdr.handlers?.onEvent({
      seq: 4, type: "status", terminal: "t9",
      data: { status: { state: "idle", app: "antigravity" }, reported: true, status_ms: clock.nowMs },
    });
    expect(svc.listAgents({ kind: "owner" }).projects[0]?.agents[0]).toMatchObject({
      id: "m1:t9", status: "idle", waitingKind: null, statusSince: new Date(clock.nowMs).toISOString(),
    });
  } finally {
    await svc.stop();
    store.close();
    vi.useRealTimers();
  }
});
