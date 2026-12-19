import {
  LOCAL_MACHINE_CODE,
  ListAgentsOutputSchema,
  MachineCodeSchema,
  OTHER_PROJECT_SUMMARY,
  deriveLocalProjectId,
  deriveRemoteProjectId,
  isProjectCompatibleWithMachine,
  type AgentSummary,
  type ProjectSummary,
  type Segment5BoardEvent,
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
import { resolveParentTerminalId } from "./board-machine-registry.ts";
import { createBoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";

/*
 * #759（M1a）验收标准 1、2：跨设备父子与 orca 唯一组号跨设备归项目。
 * 主控机视角（herdr-core 0.1.23 实测）：远端终端的 parent 不带 "/" 时父终端在主控机 m1；
 * 远端同机父终端带 "<设备名>/" 前缀。
 */
const CREATED_MS = Date.parse("2026-12-18T10:00:00.000Z");
const WG = "wg-746-abc123";
const LEAD_HOME = "/work/lead-home";
const REPO_DIR = "/work/repo-a";
const LOCAL_ONLY_DIR = "/work/local-only";
const M2 = MachineCodeSchema.parse("m2");

const REPO_ID = deriveRemoteProjectId("https://example.com/example-org/repo-a.git");
if (REPO_ID === null) throw new Error("invalid fixture origin");
const REPO_A: ProjectSummary = { kind: "remote_repo", id: REPO_ID, machineCode: null, name: "repo-a" };

const REMOTE_BOX: HerdrMachineView = {
  name: "box", target: "ssh-box", id: "core-id-box", host: "box-host",
  session: "default", version: "0.1.23", state: "connected",
};

function aiRecord(
  address: string,
  cwd: string,
  extra: { readonly parent?: string; readonly labels?: Readonly<Record<string, string>> } = {},
): HerdrTerminal {
  return HerdrTerminalSchema.parse({
    address, name: address.replace("/", "-"), parent: extra.parent ?? null, labels: extra.labels ?? {},
    argv: ["claude"], cwd, state: "live", created_ms: CREATED_MS, title: "", turn: 1, reported: true,
    status: { state: "working", app: "claude-code", msg: "Working" }, status_ms: CREATED_MS, foreground: null,
  });
}

class FakeHerdr implements HerdrClientPort {
  private readonly terminals: readonly HerdrTerminal[];
  private handlers: HerdrClientHandlers | null = null;
  private seq = 1;

  constructor(terminals: readonly HerdrTerminal[]) {
    this.terminals = terminals;
  }

  async start(handlers: HerdrClientHandlers): Promise<void> {
    this.handlers = handlers;
    await handlers.onSnapshot({
      source: "initial", seq: 1, terminals: this.terminals, machines: [REMOTE_BOX],
      localCore: { id: "core-id-main", name: "main-host" },
    });
  }

  async emit(type: string, terminal: string, data: unknown): Promise<void> {
    this.seq += 1;
    await this.handlers?.onEvent({ seq: this.seq, type, terminal, data });
  }

  listTerminals() {
    return Promise.resolve({ terminals: [...this.terminals], hidden_finished: 0, machines: [REMOTE_BOX] });
  }

  listMachines() {
    return Promise.resolve([REMOTE_BOX]);
  }

  execOnMachine() {
    return Promise.resolve(fakeHcExecResult());
  }

  isConnected(): boolean {
    return true;
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

function projectForCwd(machineCode: string, cwd: string): ProjectSummary {
  if (cwd === REPO_DIR) return REPO_A;
  if (cwd === LOCAL_ONLY_DIR) {
    const code = MachineCodeSchema.parse(machineCode);
    return { kind: "local", id: deriveLocalProjectId(code, cwd), machineCode: code, name: "local-only" };
  }
  return OTHER_PROJECT_SUMMARY;
}

async function startBoard(terminals: readonly HerdrTerminal[]) {
  const now = (): Date => new Date(CREATED_MS);
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const herdr = new FakeHerdr(terminals);
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 500, retentionMaxHours: 24, now });
  const board = createBoardService({
    herdrClient: herdr,
    projectResolver: {
      resolveProject: (input) => Promise.resolve(projectForCwd(input.machineCode, input.cwd)),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    store, eventBus, logger: createNoopLogger(), activityThrottleMs: 0,
    crashedAgentRetentionHours: 24, machinePollIntervalMs: 60_000, now,
  });
  await board.start();
  const stop = async (): Promise<void> => {
    await board.stop();
    store.close();
  };
  return { board, herdr, stop };
}

function listedAgents(board: { listAgents: (viewer: { kind: "owner" }) => unknown }): Map<string, AgentSummary> {
  const output = ListAgentsOutputSchema.parse(board.listAgents({ kind: "owner" }));
  const agents = new Map<string, AgentSummary>();
  for (const project of output.projects) {
    for (const agent of project.agents) agents.set(agent.id, agent);
  }
  return agents;
}

async function nextAgentUpsert(
  stream: AsyncIterator<Segment5BoardEvent>,
  agentId: string,
): Promise<Segment5BoardEvent> {
  for (let i = 0; i < 20; i += 1) {
    const item = await stream.next();
    if (item.done === true) break;
    if (item.value.kind === "agent_upserted" && item.value.agent.id === agentId) return item.value;
  }
  throw new Error(`no agent_upserted frame for ${agentId}`);
}

it("#759 验收1 resolveParentTerminalId：远端 m2 裸 parent 归 m1，远端前缀归 m2，本地裸 parent 归 m1，非法或未知前缀为 null", () => {
  const resolve = (rawParent: string, owner: typeof M2) =>
    resolveParentTerminalId({
      rawParent,
      ownerMachineCode: owner,
      resolvePrefixMachineCode: (prefix) => (prefix === "box" ? M2 : null),
    });
  expect(resolve("t1", M2)).toBe("m1:t1");
  expect(resolve("box/t4", M2)).toBe("m2:t4");
  expect(resolve("t1", LOCAL_MACHINE_CODE)).toBe("m1:t1");
  expect(resolve("unknown/t1", M2)).toBeNull();
  expect(resolve("unknown/t1", LOCAL_MACHINE_CODE)).toBeNull();
  expect(resolve("/t1", M2)).toBeNull();
  expect(resolve("box/", M2)).toBeNull();
  expect(resolve("box/sub/t1", M2)).toBeNull();
});

it("#759 验收1 BoardService 快照：主控机负责人 m1:t1 与远端工人 m2:t4（parent \"t1\"）建立跨机父子链，远端同机带前缀父终端仍归 m2", async () => {
  const h = await startBoard([
    aiRecord("t1", LEAD_HOME, { labels: { role: "lead" } }),
    aiRecord("box/t4", REPO_DIR, { parent: "t1" }),
    aiRecord("box/t5", REPO_DIR, { parent: "box/t4" }),
  ]);
  const agents = listedAgents(h.board);
  expect(agents.get("m2:t4")?.machineCode).toBe("m2");
  expect(agents.get("m2:t4")?.parentTerminalId).toBe("m1:t1");
  expect(agents.get("m2:t5")?.parentTerminalId).toBe("m2:t4");
  expect(agents.get("m1:t1")?.parentTerminalId).toBeNull();
  await h.stop();
});

it("#759 验收1 BoardService 事件：远端新建工人 box/t4（parent \"t1\"）推送的 agent_upserted 指向主控机 m1:t1", async () => {
  const h = await startBoard([aiRecord("t1", LEAD_HOME, { labels: { role: "lead" } })]);
  const ac = new AbortController();
  const stream = h.board.subscribeEvents(undefined, ac.signal);
  expect((await stream.next()).value?.kind).toBe("snapshot");

  await h.herdr.emit("created", "box/t4", aiRecord("box/t4", REPO_DIR, { parent: "t1" }));
  expect(await nextAgentUpsert(stream, "m2:t4")).toMatchObject({
    kind: "agent_upserted",
    agent: { id: "m2:t4", machineCode: "m2", parentTerminalId: "m1:t1" },
  });
  expect(listedAgents(h.board).get("m2:t4")?.parentTerminalId).toBe("m1:t1");
  ac.abort();
  await h.stop();
});

it("#759 验收2 跨设备 wg-746-abc123：主控机非仓库目录负责人与远端仓库目录工人合并归入该 remote_repo 项目（快照）", async () => {
  const h = await startBoard([
    aiRecord("t1", LEAD_HOME, { labels: { role: "lead", group: WG } }),
    aiRecord("box/t4", REPO_DIR, { labels: { group: WG } }),
  ]);
  const output = ListAgentsOutputSchema.parse(h.board.listAgents({ kind: "owner" }));
  const repoGroup = output.projects.find((p) => p.id === REPO_A.id);
  expect(repoGroup?.agents.map((a) => a.id).sort()).toEqual(["m1:t1", "m2:t4"]);
  expect(listedAgents(h.board).get("m1:t1")?.projectId).toBe(REPO_A.id);
  await h.stop();
});

it("#759 验收2 跨设备 wg-746-abc123：远端工人后到（created 事件）时主控机负责人也改归该 remote_repo 项目", async () => {
  const h = await startBoard([aiRecord("t1", LEAD_HOME, { labels: { role: "lead", group: WG } })]);
  expect(listedAgents(h.board).get("m1:t1")?.projectId).toBe(OTHER_PROJECT_SUMMARY.id);

  await h.herdr.emit("created", "box/t4", aiRecord("box/t4", REPO_DIR, { labels: { group: WG } }));
  const agents = listedAgents(h.board);
  expect(agents.get("m2:t4")?.projectId).toBe(REPO_A.id);
  expect(agents.get("m1:t1")?.projectId).toBe(REPO_A.id);
  await h.stop();
});

it("#759 验收2 跨设备组员在 local:m2 仓库时，绝不把 local:m2 项目赋给 m1 组员（输出过 ListAgentsOutputSchema）", async () => {
  const h = await startBoard([
    aiRecord("t1", LEAD_HOME, { labels: { role: "lead", group: WG } }),
    aiRecord("box/t4", LOCAL_ONLY_DIR, { labels: { group: WG } }),
    aiRecord("box/t5", LOCAL_ONLY_DIR, { labels: { group: WG } }),
    aiRecord("box/t6", REPO_DIR, { labels: { group: WG } }),
  ]);
  const agents = listedAgents(h.board);
  const lead = agents.get("m1:t1");
  expect(lead).toBeDefined();
  expect(lead?.projectId.startsWith("local:")).toBe(false);
  expect(isProjectCompatibleWithMachine(lead?.projectId ?? "local:m2:missing", "m1")).toBe(true);
  for (const id of ["m2:t4", "m2:t5", "m2:t6"]) {
    expect(isProjectCompatibleWithMachine(agents.get(id)?.projectId ?? "local:m1:missing", "m2")).toBe(true);
  }
  await h.stop();
});

it("#759 验收2 跨设备组员只在 local:m2 仓库（无远端）时，m1 组员不被赋 local:m2 项目", async () => {
  const h = await startBoard([
    aiRecord("t1", LEAD_HOME, { labels: { role: "lead", group: WG } }),
    aiRecord("box/t4", LOCAL_ONLY_DIR, { labels: { group: WG } }),
  ]);
  const agents = listedAgents(h.board);
  expect(agents.get("m1:t1")?.projectId).toBe(OTHER_PROJECT_SUMMARY.id);
  expect(agents.get("m2:t4")?.projectId).toBe(deriveLocalProjectId(M2, LOCAL_ONLY_DIR));
  await h.stop();
});

it("#759 验收2 非 orca 组号（side、近似 wg-746-abc12 / wg-746-ABC123）在不同设备上仍按设备分开归项目，不互相合并", async () => {
  const h = await startBoard([
    aiRecord("t1", REPO_DIR, { labels: { group: "side" } }),
    aiRecord("t2", LEAD_HOME, { labels: { group: "side" } }),
    aiRecord("box/t4", LEAD_HOME, { labels: { group: "side" } }),
    aiRecord("t6", REPO_DIR, { labels: { group: "wg-746-abc12" } }),
    aiRecord("box/t7", LEAD_HOME, { labels: { group: "wg-746-abc12" } }),
    aiRecord("t8", REPO_DIR, { labels: { group: "wg-746-ABC123" } }),
    aiRecord("box/t9", LEAD_HOME, { labels: { group: "wg-746-ABC123" } }),
  ]);
  const agents = listedAgents(h.board);
  expect(agents.get("m1:t2")?.projectId).toBe(REPO_A.id);
  expect(agents.get("m2:t4")?.projectId).toBe(OTHER_PROJECT_SUMMARY.id);
  expect(agents.get("m2:t7")?.projectId).toBe(OTHER_PROJECT_SUMMARY.id);
  expect(agents.get("m2:t9")?.projectId).toBe(OTHER_PROJECT_SUMMARY.id);
  await h.stop();
});
