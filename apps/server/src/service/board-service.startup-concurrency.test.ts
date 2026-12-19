import { deriveLocalProjectId, type ListAgentsOutput, type ProjectSummary } from "@orca-board/contract";
import { expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientHandlers, HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createBoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";

// 几十个终端、每个都要慢解析项目：串行时 maxInFlight 恒为 1，全放开时等于终端数。
const TERMINAL_COUNT = 40;
const CREATED_MS = Date.parse("2026-12-18T08:00:00.000Z");

class SnapshotOnlyHerdrClient implements HerdrClientPort {
  private readonly terminals: readonly HerdrTerminal[];
  constructor(terminals: readonly HerdrTerminal[]) { this.terminals = terminals; }
  async start(handlers: HerdrClientHandlers): Promise<void> {
    await handlers.onSnapshot({ source: "initial", seq: 1, terminals: [...this.terminals], machines: [] });
  }
  listTerminals() { return Promise.resolve({ terminals: [...this.terminals], hidden_finished: 0, machines: [] }); }
  listMachines() { return Promise.resolve([]); }
  execOnMachine() { return Promise.resolve(fakeHcExecResult({ ms: 1 })); }
  isConnected(): boolean { return true; }
  close(): Promise<void> { return Promise.resolve(); }
}

function terminalIndexes(): number[] {
  return [...Array(TERMINAL_COUNT).keys()].map((i) => i + 1);
}

function makeAiTerminal(index: number): HerdrTerminal {
  return {
    address: `t${String(index)}`, name: `ai-${String(index)}`, parent: null, labels: {}, argv: ["claude"],
    cwd: `/repo/slow-${String(index)}`, state: "live", created_ms: CREATED_MS + index, title: "", turn: 1,
    reported: true, status: { state: "working", app: "claude-code", msg: "Running" }, status_ms: CREATED_MS, foreground: null,
  };
}

function nextMacrotask(): Promise<void> {
  return new Promise<void>((resolve) => { setImmediate(resolve); });
}

// 每次解析要等若干个宏任务才返回（不靠墙钟），同时记录同一时刻在解析中的最大个数。
function createGatedResolver(ticksFor: (index: number) => number) {
  let inFlight = 0;
  let maxInFlight = 0;
  let calls = 0;
  const resolver: ProjectResolverPort = {
    async resolveProject(input): Promise<ProjectSummary> {
      calls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const index = Number(input.cwd.slice(input.cwd.lastIndexOf("-") + 1));
      try {
        for (let tick = 0; tick < ticksFor(index); tick += 1) await nextMacrotask();
      } finally {
        inFlight -= 1;
      }
      return { kind: "local", id: deriveLocalProjectId(input.machineCode, input.cwd), machineCode: input.machineCode, name: `slow-${String(index)}` };
    },
    lookupRemoteRepo: () => Promise.resolve(null),
    clearCache: () => undefined,
  };
  return { resolver, stats: () => ({ calls, maxInFlight }) };
}

async function startBoardWithSlowResolver(ticksFor: (index: number) => number): Promise<{
  readonly view: ListAgentsOutput;
  readonly calls: number;
  readonly maxInFlight: number;
}> {
  const terminals = terminalIndexes().map(makeAiTerminal);
  const gated = createGatedResolver(ticksFor);
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const now = () => new Date(CREATED_MS + 60_000);
  const service = createBoardService({
    herdrClient: new SnapshotOnlyHerdrClient(terminals),
    projectResolver: gated.resolver,
    store,
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 5000, retentionMaxHours: 24, now }),
    logger: createNoopLogger(),
    activityThrottleMs: 400,
    crashedAgentRetentionHours: 24,
    machinePollIntervalMs: 60_000,
    now,
  });
  await service.start();
  const view = service.listAgents({ kind: "owner" });
  await service.stop();
  return { view, ...gated.stats() };
}

function agentIdsOf(view: ListAgentsOutput): string[] {
  return view.projects.flatMap((project) => project.agents.map((agent) => agent.id)).sort();
}

it("AC1: 初始快照准备多个慢解析终端时有界并发解析项目，全部终端都能从 listAgents 查到", async () => {
  const run = await startBoardWithSlowResolver((index) => (index % 4) + 2);
  const expectedIds = terminalIndexes().map((i) => `m1:t${String(i)}`).sort();

  expect(run.calls).toBeGreaterThanOrEqual(TERMINAL_COUNT);
  expect(run.maxInFlight, "初始快照仍逐个串行解析项目").toBeGreaterThanOrEqual(2);
  expect(run.maxInFlight, "并发没有上限：所有终端同时解析").toBeLessThan(TERMINAL_COUNT);
  expect(agentIdsOf(run.view)).toEqual(expectedIds);
  expect(run.view.projects).toHaveLength(TERMINAL_COUNT);
});

it("AC1: 解析完成顺序被打乱时归组结果保持确定，与顺序完成时一致", async () => {
  const inOrder = await startBoardWithSlowResolver(() => 2);
  const shuffled = await startBoardWithSlowResolver((index) => ((index * 7) % 5) + 1);

  expect(shuffled.maxInFlight, "初始快照仍逐个串行解析项目").toBeGreaterThanOrEqual(2);
  expect(shuffled.maxInFlight).toBeLessThan(TERMINAL_COUNT);
  expect(agentIdsOf(shuffled.view)).toHaveLength(TERMINAL_COUNT);
  expect(shuffled.view.projects).toEqual(inOrder.view.projects);
});
