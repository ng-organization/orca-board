import {
  deriveLocalProjectId,
  type AgentSummary,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type {
  HerdrClientHandlers,
  HerdrClientPort,
  HerdrMachineView,
  HerdrTerminal,
} from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createBoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";

class StubHerdrClient implements HerdrClientPort {
  handlers: HerdrClientHandlers | null = null;
  terminals: HerdrTerminal[] = [];
  readonly machines: HerdrMachineView[] = [];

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

const BASE_CREATED_MS = Date.parse("2026-12-20T08:00:00.000Z");

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: "t-seat-1",
    name: "duty-agent",
    parent: null,
    labels: {},
    argv: ["claude"],
    cwd: "/repo/demo",
    state: "live",
    created_ms: BASE_CREATED_MS,
    pid: 4100,
    title: "",
    turn: 1,
    reported: true,
    status: { state: "idle", app: "claude-code" },
    status_ms: BASE_CREATED_MS + 1_000,
    foreground: {
      pid: 4200,
      name: "claude",
      argv: ["claude"],
      cwd: "/repo/demo",
    },
    ...overrides,
  };
}

function readInstanceKey(agent: AgentSummary | undefined): string | undefined {
  if (agent === undefined) return undefined;
  const raw: unknown = Reflect.get(agent, "instanceKey");
  return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}

async function listFirstAgentInstanceKey(terminal: HerdrTerminal): Promise<string | undefined> {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const herdr = new StubHerdrClient();
  herdr.terminals = [terminal];
  const service = createBoardService({
    herdrClient: herdr,
    projectResolver: {
      resolveProject: (input) =>
        Promise.resolve({
          kind: "local",
          id: deriveLocalProjectId(input.machineCode, input.cwd),
          machineCode: input.machineCode,
          name: "demo",
        }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache(): void {
        // no-op
      },
    },
    store,
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 24 }),
    logger: createNoopLogger(),
    activityThrottleMs: 100,
    crashedAgentRetentionHours: 24,
    machinePollIntervalMs: 60_000,
    now: () => new Date(BASE_CREATED_MS + 5_000),
  });
  try {
    await service.start();
    const first = service.listAgents({ kind: "owner" }).projects[0]?.agents[0];
    return readInstanceKey(first);
  } finally {
    await service.stop();
    store.close();
  }
}

it("终端退出重建、沿用同一编号时（created_ms 变化），名单里的 instanceKey 必须改变", async () => {
  const before = await listFirstAgentInstanceKey(makeTerminal());
  const after = await listFirstAgentInstanceKey(
    makeTerminal({ created_ms: BASE_CREATED_MS + 60_000, pid: 5100 }),
  );
  expect(before, "名单里的 AI 摘要应带非空 instanceKey").toEqual(expect.any(String));
  expect(after, "重建后的 AI 摘要应带非空 instanceKey").toEqual(expect.any(String));
  expect(after).not.toBe(before);
});

it("同一终端里 AI 退出后重新启动新 AI（created_ms 与 pid 不变、foreground.pid 变化），instanceKey 必须改变", async () => {
  const before = await listFirstAgentInstanceKey(makeTerminal());
  const after = await listFirstAgentInstanceKey(
    makeTerminal({
      foreground: {
        pid: 4999,
        name: "claude",
        argv: ["claude"],
        cwd: "/repo/demo",
      },
    }),
  );
  expect(before, "名单里的 AI 摘要应带非空 instanceKey").toEqual(expect.any(String));
  expect(after, "同一终端换了前台进程后应带非空 instanceKey").toEqual(expect.any(String));
  expect(after).not.toBe(before);
});

it("后台重启且底层 AI 没变时，重新投影出的 instanceKey 保持一致", async () => {
  const firstRun = await listFirstAgentInstanceKey(makeTerminal());
  const secondRun = await listFirstAgentInstanceKey(makeTerminal());
  expect(firstRun, "名单里的 AI 摘要应带非空 instanceKey").toEqual(expect.any(String));
  expect(secondRun).toBe(firstRun);
});

it("同一个 AI 清空对话或进入新一轮（turn、status_ms、title 变了，但终端与前台进程没变），instanceKey 保持不变", async () => {
  const before = await listFirstAgentInstanceKey(makeTerminal());
  const after = await listFirstAgentInstanceKey(
    makeTerminal({
      turn: 9,
      title: "新会话标题",
      status_ms: BASE_CREATED_MS + 120_000,
      status: { state: "working", app: "claude-code", msg: "重新开始" },
    }),
  );
  expect(before, "名单里的 AI 摘要应带非空 instanceKey").toEqual(expect.any(String));
  expect(after).toBe(before);
});
