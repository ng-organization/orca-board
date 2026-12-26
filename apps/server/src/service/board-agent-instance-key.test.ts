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

/** 起一个看板，先给第一份终端，再依次换成后面几份；返回每一步名单里的那个 AI，和换终端以后补发给断线页面的变化。 */
async function runBoard(first: HerdrTerminal, ...later: readonly HerdrTerminal[]) {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const now = (): Date => new Date(BASE_CREATED_MS + 5_000);
  const herdr = new StubHerdrClient();
  herdr.terminals = [first];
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
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 24, now }),
    logger: createNoopLogger(),
    activityThrottleMs: 100,
    crashedAgentRetentionHours: 24,
    extraKnownCommands: [{ provider: "claude_code", names: ["my-claude"] }],
    machinePollIntervalMs: 60_000,
    now,
  });
  const listFirst = (): AgentSummary | undefined => service.listAgents({ kind: "owner" }).projects[0]?.agents[0];
  try {
    await service.start();
    const agents = [listFirst()];
    const seqAtDrop = store.getEventRetentionBounds().latestSeq;
    for (const [index, terminal] of later.entries()) {
      await herdr.handlers?.onSnapshot({ source: "reconnect", seq: index + 2, terminals: [terminal], machines: herdr.machines });
      agents.push(listFirst());
    }
    const replay = store.replayBoardEventsAfter(seqAtDrop, store.getEventRetentionBounds().latestSeq);
    return { agents, replayed: replay.ok ? replay.events : [] };
  } finally {
    await service.stop();
    store.close();
  }
}

async function listFirstAgentInstanceKey(terminal: HerdrTerminal): Promise<string | undefined> {
  const { agents } = await runBoard(terminal);
  return readInstanceKey(agents[0]);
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

it("同一终端里只有前台那个 AI 换了、别的都没变：断线页面重连补发的变化里带着新的 instanceKey", async () => {
  const { agents, replayed } = await runBoard(
    makeTerminal(),
    makeTerminal({ foreground: { pid: 4999, name: "claude", argv: ["claude"], cwd: "/repo/demo" } }),
  );
  const [before, after] = agents.map(readInstanceKey);
  expect(after).toEqual(expect.any(String));
  expect(after).not.toBe(before);
  const sent = replayed.flatMap((event) => (event.kind === "agent_upserted" ? [readInstanceKey(event.agent)] : []));
  expect(sent.at(-1), "页面靠补发的变化才知道换了人").toBe(after);
});

it("agy 的前台是 python 起的 agy-swap，也认得出：有 instanceKey，换了人就变", async () => {
  const agyTerminal = (pid: number): HerdrTerminal =>
    makeTerminal({
      argv: ["agy-swap", "run", "3"],
      status: { state: "idle", app: "antigravity" },
      foreground: { pid, name: "python3.13", argv: ["/opt/tools/agy-swap/bin/python", "/opt/bin/agy-swap", "run", "3"], cwd: "/repo/demo" },
    });
  const { agents } = await runBoard(agyTerminal(4200), agyTerminal(4999));
  const [before, after] = agents.map(readInstanceKey);
  expect(before).toEqual(expect.any(String));
  expect(after).toEqual(expect.any(String));
  expect(after).not.toBe(before);
});

const UNREADABLE_FOREGROUNDS: readonly { readonly name: string; readonly foreground: HerdrTerminal["foreground"] }[] = [
  { name: "读不到", foreground: null },
  { name: "进程号是 0", foreground: { pid: 0, name: "claude", argv: ["claude"], cwd: "/repo/demo" } },
  { name: "是认不出的程序（临时开了编辑器）", foreground: { pid: 9999, name: "vim", argv: ["vim", "/tmp/note"], cwd: "/repo/demo" } },
];

it.each(UNREADABLE_FOREGROUNDS)("前台程序$name：沿用上一次的 instanceKey，恢复以后也不变", async ({ foreground }) => {
  const { agents } = await runBoard(makeTerminal(), makeTerminal({ foreground }), makeTerminal());
  const keys = agents.map(readInstanceKey);
  expect(keys[0]).toEqual(expect.any(String));
  expect(keys).toEqual([keys[0], keys[0], keys[0]]);
});

it.each(UNREADABLE_FOREGROUNDS)("后台刚重启、前台程序$name，没有上一次的值：当不知道，不给 instanceKey", async ({ foreground }) => {
  expect(await listFirstAgentInstanceKey(makeTerminal({ foreground }))).toBeUndefined();
});

it("终端重建过（created_ms、pid 变了）而前台一时读不到：不许沿用上一个 AI 的 instanceKey", async () => {
  const { agents } = await runBoard(
    makeTerminal(),
    makeTerminal({ created_ms: BASE_CREATED_MS + 1_000, pid: 5100, foreground: null }),
  );
  const [before, after] = agents.map(readInstanceKey);
  expect(before).toEqual(expect.any(String));
  expect(after).not.toBe(before);
});

it("AI 崩了、底层不再给前台程序：还是原来那个，instanceKey 不变", async () => {
  const { agents } = await runBoard(
    makeTerminal(),
    makeTerminal({ state: "finished", foreground: null, exit_code: 1, reason: "exited", finished_ms: BASE_CREATED_MS + 4_000 }),
  );
  expect(agents[1]?.status).toBe("error");
  expect(readInstanceKey(agents[1])).toBe(readInstanceKey(agents[0]));
});

/** 配置文件 known_commands 里自己加的命令起的 AI。 */
function customTerminal(pid: number): HerdrTerminal {
  return makeTerminal({
    argv: ["my-claude"],
    foreground: { pid, name: "my-claude", argv: ["/opt/bin/my-claude"], cwd: "/repo/demo" },
  });
}

it("配置里自己加的命令起的 AI：也有 instanceKey，换了人就变", async () => {
  const { agents } = await runBoard(customTerminal(4200), customTerminal(4999));
  const [before, after] = agents.map(readInstanceKey);
  expect(before).toEqual(expect.any(String));
  expect(after).toEqual(expect.any(String));
  expect(after).not.toBe(before);
});

it("同一终端里从 claude 换成配置里自己加的 AI：不许沿用上一个 AI 的 instanceKey", async () => {
  const { agents } = await runBoard(makeTerminal(), customTerminal(4999));
  const [before, after] = agents.map(readInstanceKey);
  expect(before).toEqual(expect.any(String));
  expect(after).not.toBe(before);
});
