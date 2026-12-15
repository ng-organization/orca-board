import {
  BoardEventSchema,
  ListAgentsOutputSchema,
  RemoteRepoProjectIdSchema,
  type AgentSummary,
  type PlainTerminalSummary,
  type ProjectSummary,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type {
  HerdrClientHandlers,
  HerdrClientPort,
  HerdrMachineState,
  HerdrMachineView,
  HerdrTerminal,
} from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import { createSqliteStore, type StoragePort } from "../adapters/sqlite-store.ts";
import { createBoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";

const BASE_MS = Date.parse("2026-12-10T08:00:00.000Z");
const SHARED_REPO_ID = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");

class StubReachabilityHerdrClient implements HerdrClientPort {
  handlers: HerdrClientHandlers | null = null;
  machines: HerdrMachineView[] = [];
  terminals: HerdrTerminal[] = [];

  async start(handlers: HerdrClientHandlers): Promise<void> {
    this.handlers = handlers;
    await handlers.onSnapshot({
      source: "initial",
      seq: 1,
      terminals: this.terminals,
      machines: this.machines,
    });
  }
  listTerminals() {
    return Promise.resolve({
      terminals: this.terminals,
      hidden_finished: 0,
      machines: this.machines,
    });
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

function makeMachine(state: HerdrMachineState): HerdrMachineView {
  return {
    name: "box2",
    target: "ssh",
    id: "box2-core-id",
    host: "box2-host",
    session: "box2-session",
    version: "0.1.23",
    state,
  };
}

function makeLayoutTerminals(): HerdrTerminal[] {
  return [
    {
      address: "t1", name: "local-lead", parent: null, labels: {}, argv: ["claude"],
      cwd: "/work/reach-repo", state: "live", created_ms: BASE_MS, title: "",
      turn: 1, reported: true, status: { state: "idle", app: "claude-code" }, status_ms: BASE_MS + 1_000,
      foreground: { pid: 4001, name: "claude", argv: ["claude"], cwd: "/work/reach-repo" },
    },
    {
      address: "box2/t1", name: "remote-claude", parent: null, labels: {}, argv: ["claude"],
      cwd: "/box2/reach-repo", state: "live", created_ms: BASE_MS + 1_000, title: "",
      turn: 1, reported: true, status: { state: "working", app: "claude-code" }, status_ms: BASE_MS + 2_000,
      foreground: { pid: 4002, name: "claude", argv: ["claude"], cwd: "/box2/reach-repo" },
    },
    {
      address: "box2/t2", name: "crashed-claude", parent: null, labels: {}, argv: ["claude"],
      cwd: "/box2/reach-repo", state: "finished", created_ms: BASE_MS + 2_000, finished_ms: BASE_MS + 30_000,
      exit_code: 1, signal: null, reason: "exited", title: "", turn: 1, reported: true,
      status: null, status_ms: null, foreground: null,
    },
    {
      address: "box2/t3", name: "remote-shell", parent: null, labels: {}, argv: ["bash"],
      cwd: "/box2/reach-repo", state: "live", created_ms: BASE_MS + 3_000, title: "",
      turn: 0, reported: false, status: null, status_ms: null,
      foreground: { pid: 4003, name: "bash", argv: ["bash"], cwd: "/box2/reach-repo" },
    },
  ];
}

function createReachabilityFixture(existingStore?: StoragePort) {
  const store = existingStore ?? createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const now = () => new Date(BASE_MS + 60_000);
  const sharedProject: ProjectSummary = {
    kind: "remote_repo", id: SHARED_REPO_ID, machineCode: null, name: "reach-repo",
  };
  const resolver: ProjectResolverPort = {
    resolveProject: () => Promise.resolve(sharedProject),
    lookupRemoteRepo: () => Promise.resolve(null),
    clearCache: () => undefined,
  };
  const herdr = new StubReachabilityHerdrClient();
  herdr.machines = [makeMachine("connected")];
  herdr.terminals = makeLayoutTerminals();
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 500, retentionMaxHours: 24, now });
  const service = createBoardService({
    herdrClient: herdr, projectResolver: resolver, store, eventBus, logger: createNoopLogger(),
    activityThrottleMs: 100, crashedAgentRetentionHours: 24, machinePollIntervalMs: 60_000, now,
  });
  return { store, herdr, service };
}

function indexGroupMembers(output: ReturnType<typeof ListAgentsOutputSchema.parse>): {
  readonly agents: ReadonlyMap<string, AgentSummary>;
  readonly terminals: ReadonlyMap<string, PlainTerminalSummary>;
} {
  const agents = new Map<string, AgentSummary>();
  const terminals = new Map<string, PlainTerminalSummary>();
  for (const project of output.projects) {
    for (const agent of project.agents) agents.set(agent.id, agent);
    for (const terminal of project.terminals ?? []) terminals.set(terminal.id, terminal);
  }
  return { agents, terminals };
}

it("marks live and crashed remote agents unreachable alongside plain terminals across disconnect and reconnect (#415)", async () => {
  const { store, herdr, service } = createReachabilityFixture();
  await service.start();

  const initial = ListAgentsOutputSchema.parse(service.listAgents({ kind: "owner" }));
  const before = indexGroupMembers(initial);
  expect(before.agents.get("m1:t1")?.machineReachable).toBeUndefined();
  expect(before.agents.get("m2:t1")?.machineReachable).toBeUndefined();
  expect(before.agents.get("m2:t2")?.machineReachable).toBeUndefined();
  expect(before.terminals.get("m2:t3")?.machineReachable).toBeUndefined();

  const seqBeforeDisconnect = initial.latestSeq;
  herdr.machines = [makeMachine("unreachable")];
  await herdr.handlers?.onSnapshot({ source: "reconnect", seq: 2, terminals: herdr.terminals, machines: herdr.machines });

  const disconnected = ListAgentsOutputSchema.parse(service.listAgents({ kind: "owner" }));
  const mid = indexGroupMembers(disconnected);
  expect(mid.agents.get("m1:t1")?.machineReachable).toBeUndefined();
  expect(mid.agents.get("m2:t1")).toMatchObject({ status: "working", machineReachable: false });
  expect(mid.agents.get("m2:t2")).toMatchObject({ status: "error", machineReachable: false });
  expect(mid.terminals.get("m2:t3")).toMatchObject({ machineReachable: false });

  const disconnectEvents: readonly Segment5BoardEvent[] = store.listBoardEventsAfter(seqBeforeDisconnect);
  expect(
    disconnectEvents
      .filter((ev) => ev.kind === "agent_upserted")
      .map((ev) => ({ id: ev.agent.id, reach: ev.agent.machineReachable }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  ).toEqual([{ id: "m2:t1", reach: false }, { id: "m2:t2", reach: false }]);

  const ac = new AbortController();
  const streamIter = service.subscribeEvents(undefined, ac.signal)[Symbol.asyncIterator]();
  const firstFrame = await streamIter.next();
  ac.abort();
  await streamIter.return();
  expect(firstFrame.done).toBe(false);
  expect(BoardEventSchema.safeParse(firstFrame.value).success).toBe(true);

  const seqBeforeReconnect = disconnected.latestSeq;
  herdr.machines = [makeMachine("connected")];
  await service.pollMachinesOnce();

  const reconnected = ListAgentsOutputSchema.parse(service.listAgents({ kind: "owner" }));
  const after = indexGroupMembers(reconnected);
  expect(after.agents.get("m1:t1")?.machineReachable).toBeUndefined();
  expect(after.agents.get("m2:t1")?.machineReachable).toBeUndefined();
  expect(after.agents.get("m2:t2")?.machineReachable).toBeUndefined();
  expect(after.terminals.get("m2:t3")?.machineReachable).toBeUndefined();
  expect(
    store
      .listBoardEventsAfter(seqBeforeReconnect)
      .filter((ev) => ev.kind === "agent_upserted")
      .map((ev) => ({ id: ev.agent.id, reach: ev.agent.machineReachable }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  ).toEqual([{ id: "m2:t1", reach: undefined }, { id: "m2:t2", reach: undefined }]);

  await service.stop();
  store.close();
});

it("syncs waiting agents and SQLite-restored crash entries when machine poll or restart sees unreachable remote (#415)", async () => {
  const { store, herdr, service } = createReachabilityFixture();
  await service.start();
  await herdr.handlers?.onEvent({
    seq: 2, type: "status", terminal: "box2/t1",
    data: { status: { state: "blocked", kind: "permission", app: "claude-code" }, reported: true, status_ms: BASE_MS + 5_000 },
  });

  const seqBefore = service.listAgents({ kind: "owner" }).latestSeq;
  herdr.machines = [makeMachine("unreachable")];
  await service.pollMachinesOnce();

  const disconnected = ListAgentsOutputSchema.parse(service.listAgents({ kind: "owner" }));
  const members = indexGroupMembers(disconnected);
  expect(members.agents.get("m1:t1")?.machineReachable).toBeUndefined();
  expect(members.agents.get("m2:t1")).toMatchObject({ status: "waiting", waitingKind: "approval", machineReachable: false });
  expect(members.agents.get("m2:t2")).toMatchObject({ status: "error", machineReachable: false });
  expect(members.terminals.get("m2:t3")).toMatchObject({ machineReachable: false });
  expect(
    store.listBoardEventsAfter(seqBefore).filter((ev) => ev.kind === "agent_upserted" || ev.kind === "terminal_upserted").length,
  ).toBe(3);
  await service.stop();

  const restartFixture = createReachabilityFixture(store);
  restartFixture.herdr.machines = [makeMachine("unreachable")];
  restartFixture.herdr.terminals = makeLayoutTerminals().filter((t) => t.address !== "box2/t2");
  await restartFixture.service.start();

  const afterRestart = ListAgentsOutputSchema.parse(restartFixture.service.listAgents({ kind: "owner" }));
  const restartMembers = indexGroupMembers(afterRestart);
  expect(restartMembers.agents.get("m2:t2")).toMatchObject({ status: "error", machineReachable: false });
  expect(restartMembers.terminals.get("m2:t3")).toMatchObject({ machineReachable: false });

  await restartFixture.service.stop();
  store.close();
});
