import {
  ListAgentsOutputSchema,
  MachineCodeSchema,
  OTHER_PROJECT_SUMMARY,
  deriveLocalProjectId,
  isProjectCompatibleWithMachine,
  type ProjectSummary,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import {
  HerdrTerminalSchema,
  type HerdrClientHandlers,
  type HerdrClientPort,
  type HerdrMachineView,
  type HerdrTerminal,
} from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createBoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";

const CREATED_MS = Date.parse("2026-12-18T10:00:00.000Z");
const LOCAL_ONLY_DIR = "/work/local-only";
const HOME_DIR = "/work/home";
const REMOTE_BOX: HerdrMachineView = {
  name: "box",
  target: "ssh-box",
  id: "core-id-box",
  host: "box-host",
  session: "default",
  version: "0.1.23",
  state: "connected",
};

function aiRecord(address: string, cwd: string, parent: string | null): HerdrTerminal {
  return HerdrTerminalSchema.parse({
    address,
    name: address.replace("/", "-"),
    parent,
    labels: {},
    argv: ["claude"],
    cwd,
    state: "live",
    created_ms: CREATED_MS,
    title: "",
    turn: 1,
    reported: true,
    status: { state: "working", app: "claude-code", msg: "Working" },
    status_ms: CREATED_MS,
    foreground: null,
  });
}

function makeFakeHerdr(terminals: readonly HerdrTerminal[]): HerdrClientPort {
  return {
    async start(handlers: HerdrClientHandlers): Promise<void> {
      await handlers.onSnapshot({
        source: "initial",
        seq: 1,
        terminals,
        machines: [REMOTE_BOX],
        localCore: { id: "core-id-main", name: "main-host" },
      });
    },
    listTerminals: () => Promise.resolve({ terminals: [...terminals], hidden_finished: 0, machines: [REMOTE_BOX] }),
    listMachines: () => Promise.resolve([REMOTE_BOX]),
    execOnMachine: () => Promise.resolve(fakeHcExecResult()),
    isConnected: () => true,
    close: () => Promise.resolve(),
  };
}

function resolveProjectForTest(machineCode: string, cwd: string): ProjectSummary {
  if (cwd === LOCAL_ONLY_DIR) {
    const code = MachineCodeSchema.parse(machineCode);
    return { kind: "local", id: deriveLocalProjectId(code, cwd), machineCode: code, name: "local-only" };
  }
  return OTHER_PROJECT_SUMMARY;
}

it("does not assign m1 local project to an m2 child terminal via cross-machine parent link", async () => {
  const now = (): Date => new Date(CREATED_MS);
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 500, retentionMaxHours: 24, now });
  const board = createBoardService({
    herdrClient: makeFakeHerdr([
      aiRecord("t1", LOCAL_ONLY_DIR, null),
      aiRecord("box/t4", HOME_DIR, "t1"),
    ]),
    projectResolver: {
      resolveProject: (input) => Promise.resolve(resolveProjectForTest(input.machineCode, input.cwd)),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    store,
    eventBus,
    logger: createNoopLogger(),
    activityThrottleMs: 0,
    crashedAgentRetentionHours: 24,
    machinePollIntervalMs: 60_000,
    now,
  });

  try {
    await board.start();
    const output = ListAgentsOutputSchema.parse(board.listAgents({ kind: "owner" }));
    const agents = output.projects.flatMap((p) => p.agents);
    const lead = agents.find((a) => a.id === "m1:t1");
    const worker = agents.find((a) => a.id === "m2:t4");
    expect(lead?.projectId).toBe(deriveLocalProjectId(MachineCodeSchema.parse("m1"), LOCAL_ONLY_DIR));
    expect(worker?.parentTerminalId).toBe("m1:t1");
    expect(worker?.projectId).toBe(OTHER_PROJECT_SUMMARY.id);
    expect(isProjectCompatibleWithMachine(worker?.projectId ?? "local:m1:missing", "m2")).toBe(true);
  } finally {
    await board.stop();
    store.close();
  }
});

it("skips incompatible remote local project while continuing parent traversal to compatible ancestor", async () => {
  const now = (): Date => new Date(CREATED_MS);
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 500, retentionMaxHours: 24, now });
  const board = createBoardService({
    herdrClient: makeFakeHerdr([
      aiRecord("t1", LOCAL_ONLY_DIR, null),
      aiRecord("box/t4", LOCAL_ONLY_DIR, "t1"),
      aiRecord("t5", HOME_DIR, "box/t4"),
    ]),
    projectResolver: {
      resolveProject: (input) => Promise.resolve(resolveProjectForTest(input.machineCode, input.cwd)),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    store,
    eventBus,
    logger: createNoopLogger(),
    activityThrottleMs: 0,
    crashedAgentRetentionHours: 24,
    machinePollIntervalMs: 60_000,
    now,
  });

  try {
    await board.start();
    const output = ListAgentsOutputSchema.parse(board.listAgents({ kind: "owner" }));
    const agents = output.projects.flatMap((p) => p.agents);
    const m1Local = deriveLocalProjectId(MachineCodeSchema.parse("m1"), LOCAL_ONLY_DIR);
    expect(agents.find((a) => a.id === "m1:t5")?.projectId).toBe(m1Local);
    expect(agents.find((a) => a.id === "m2:t4")?.projectId).toBe(
      deriveLocalProjectId(MachineCodeSchema.parse("m2"), LOCAL_ONLY_DIR),
    );
  } finally {
    await board.stop();
    store.close();
  }
});
