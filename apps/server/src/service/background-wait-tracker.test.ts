// Rule #5 tests: persistent background commands (such as dev servers) must not keep the board
// stuck on `working` across unrelated completed rounds, while commands that started after the
// previous stop or woke the AI by finishing still count as waiting. Reclamation stays strict.
import type { AgentSummary } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import type { HerdrStatus, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { FakeHerdrClient, createClock, startBoard } from "./board-service-agent-writes-test-fixture.ts";
import { createBoardStallJudge } from "./board-stall-judgement.part.ts";
import { findMemberActivity } from "./work-group-member-activity.ts";

const DEV_SERVER: HerdrStatus = { state: "working", app: "claude-code", title: "pnpm dev" };
const TEST_ONE: HerdrStatus = { state: "working", app: "claude-code", title: "test shard 1" };
const TEST_TWO: HerdrStatus = { state: "working", app: "claude-code", title: "test shard 2" };
const TEST_ONE_DONE: HerdrStatus = { state: "done", app: "claude-code", title: "test shard 1" };
const EXTRA_CHECK: HerdrStatus = { state: "working", app: "claude-code", title: "pnpm check" };

function buildInitial(patch: Partial<HerdrTerminal> = {}, nowMs = Date.parse("2026-12-25T10:00:00.000Z")): HerdrTerminal {
  return {
    address: "t1",
    name: "meadow-worker",
    parent: null,
    labels: {},
    argv: ["claude"],
    cwd: "/work/alpha",
    state: "live",
    created_ms: nowMs - 60_000,
    title: "Run task",
    turn: 1,
    reported: true,
    pid: 4200,
    status: { state: "done", app: "claude-code" },
    status_ms: nowMs,
    foreground: { pid: 4200, name: "claude", argv: ["claude"], cwd: "/work/alpha" },
    ...patch,
  };
}

const stopCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (stopCallbacks.length > 0) {
    await stopCallbacks.pop()?.();
  }
});

async function startFixture(initial: HerdrTerminal) {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const clock = createClock();
  const herdr = new FakeHerdrClient([], [initial]);
  const board = await startBoard({ store, herdr, clock });
  const newReplyTransitions: number[] = [];
  board.onAgentLifecycleChange((event) => {
    if (event.kind === "updated" && event.status === "new_reply") {
      newReplyTransitions.push(event.turnSeq);
    }
  });
  stopCallbacks.push(async () => {
    await board.stop();
    store.close();
  });
  const currentAgent = (): AgentSummary => {
    const found = board.listAgents({ kind: "owner" }).projects.flatMap((p) => p.agents)[0];
    if (found === undefined) throw new Error("expected agent on board");
    return found;
  };
  return { board, herdr, clock, store, currentAgent, newReplyTransitions };
}

describe("常驻后台命令轮次区分", () => {
  it("单条常驻、下一轮与它无关地干完一轮 → 显示完成，但收人仍判忙", async () => {
    const { board, herdr, clock, currentAgent, newReplyTransitions } = await startFixture(
      buildInitial({ turn: 1, status: { state: "done", app: "claude-code" }, records: { dev: DEV_SERVER } }),
    );
    expect(currentAgent().status, "服务刚起来不知历史时按算在等").toBe("working");
    expect(newReplyTransitions).toEqual([]);

    clock.ms += 1_000;
    await herdr.emit("status", "t1", {
      status: { state: "working", app: "claude-code" },
      records: { dev: DEV_SERVER },
      reported: true,
      status_ms: clock.ms,
    });
    clock.ms += 1_000;
    await herdr.emit("status", "t1", {
      status: { state: "done", app: "claude-code" },
      records: { dev: DEV_SERVER },
      reported: true,
      status_ms: clock.ms,
    });
    expect(currentAgent().status).toBe("new_reply");
    expect(newReplyTransitions).toHaveLength(1);

    const runtime = board.getAgentRuntime(currentAgent().id);
    expect(runtime?.terminal).not.toBeNull();
    expect(
      runtime?.terminal !== null && runtime?.terminal !== undefined
        ? findMemberActivity(runtime.terminal)?.kind
        : undefined,
      "收人从严，不看轮次放行",
    ).toBe("background_task");

    const mark = board.markAgentRead(currentAgent().id);
    expect(mark.ok).toBe(true);
    expect(currentAgent().status).toBe("idle");
  });

  it("同一轮挂两条、一条跑完叫醒 AI、AI 停下时另一条还在跑 → 仍是处理中；第二条也跑完 → 显示完成、提醒只推一次", async () => {
    const { board, herdr, clock, currentAgent, newReplyTransitions } = await startFixture(
      buildInitial({ turn: 1, status: { state: "done", app: "claude-code" }, records: { a: TEST_ONE, b: TEST_TWO } }),
    );
    expect(currentAgent().status).toBe("working");

    clock.ms += 1_000;
    await herdr.emit("status", "t1", {
      status: { state: "working", app: "claude-code" },
      records: { a: TEST_ONE_DONE, b: TEST_TWO },
      reported: true,
      status_ms: clock.ms,
    });
    clock.ms += 1_000;
    await herdr.emit("status", "t1", {
      status: { state: "done", app: "claude-code" },
      records: { b: TEST_TWO },
      reported: true,
      status_ms: clock.ms,
    });
    expect(currentAgent().status, "被第一条跑完叫醒，第二条还在跑").toBe("working");
    expect(newReplyTransitions).toEqual([]);

    clock.ms += 1_000;
    await herdr.emit("status", "t1", {
      status: { state: "working", app: "claude-code" },
      reported: true,
      status_ms: clock.ms,
    });
    clock.ms += 1_000;
    await herdr.emit("status", "t1", {
      status: { state: "done", app: "claude-code" },
      reported: true,
      status_ms: clock.ms,
    });
    expect(currentAgent().status).toBe("new_reply");
    expect(newReplyTransitions).toHaveLength(1);

    board.markAgentRead(currentAgent().id);
    expect(currentAgent().status).toBe("idle");
    expect(newReplyTransitions).toHaveLength(1);
  });

  it("旧记录加本轮新挂一条 → 处理中", async () => {
    const { herdr, clock, currentAgent } = await startFixture(
      buildInitial({ turn: 1, status: { state: "done", app: "claude-code" }, records: { dev: DEV_SERVER } }),
    );
    clock.ms += 1_000;
    await herdr.emit("status", "t1", {
      status: { state: "working", app: "claude-code" },
      records: { dev: DEV_SERVER },
      reported: true,
      status_ms: clock.ms,
    });
    clock.ms += 1_000;
    await herdr.emit("status", "t1", {
      status: { state: "done", app: "claude-code" },
      records: { dev: DEV_SERVER },
      reported: true,
      status_ms: clock.ms,
    });
    expect(currentAgent().status).toBe("new_reply");

    clock.ms += 1_000;
    await herdr.emit("status", "t1", {
      status: { state: "working", app: "claude-code" },
      records: { dev: DEV_SERVER, check: EXTRA_CHECK },
      reported: true,
      status_ms: clock.ms,
    });
    clock.ms += 1_000;
    await herdr.emit("status", "t1", {
      status: { state: "done", app: "claude-code" },
      records: { dev: DEV_SERVER, check: EXTRA_CHECK },
      reported: true,
      status_ms: clock.ms,
    });
    expect(currentAgent().status, "本轮新挂了 check，算在等").toBe("working");
  });

  it("终端移除后清掉内存历史，再以相同地址出现时重新按算在等处理", async () => {
    const { herdr, clock, currentAgent } = await startFixture(
      buildInitial({ turn: 1, status: { state: "done", app: "claude-code" }, records: { dev: DEV_SERVER } }),
    );
    clock.ms += 1_000;
    await herdr.emit("status", "t1", {
      status: { state: "working", app: "claude-code" },
      records: { dev: DEV_SERVER },
      reported: true,
      status_ms: clock.ms,
    });
    clock.ms += 1_000;
    await herdr.emit("status", "t1", {
      status: { state: "done", app: "claude-code" },
      records: { dev: DEV_SERVER },
      reported: true,
      status_ms: clock.ms,
    });
    expect(currentAgent().status).toBe("new_reply");

    await herdr.emit("removed", "t1", {});
    await herdr.emit("created", "t1", buildInitial({
      turn: 3,
      status: { state: "done", app: "claude-code" },
      records: { dev: DEV_SERVER },
    }));
    expect(currentAgent().status, "旧历史已清空，重新出现时未知历史按算在等").toBe("working");
  });
});

type Records = Readonly<Record<string, HerdrStatus>>;
/** 内核报事件的一步：状态词和当时的后台记录；`turn` 表示离开 working 后紧跟着的那条轮次事件。 */
type Step = readonly ["working" | "done" | "idle", Records] | readonly ["turn", number];

const BOTH: Records = { a: TEST_ONE, b: TEST_TWO };
const ONE_LEFT: Records = { b: TEST_TWO };

// 永远成立的一句（决定第 180 条）：这次停下是因为有后台命令跑完、或这一轮新挂了命令，并且还有命令在跑，
// 看板就是处理中、不推提醒，跟内核按什么先后报这些事没有关系。
describe("还有本轮要等的后台命令时，事件先后不改变处理中", () => {
  it.each<{ readonly label: string; readonly seed: Records; readonly steps: readonly Step[] }>([
    {
      label: "第一条在 AI 停着时跑完（记录先撤），随后叫醒、再停下",
      seed: BOTH,
      steps: [["done", ONE_LEFT], ["working", ONE_LEFT], ["done", ONE_LEFT], ["turn", 2]],
    },
    {
      label: "第一条跑完的记录在 AI 已经开始干活后才撤",
      seed: BOTH,
      steps: [["working", BOTH], ["working", ONE_LEFT], ["done", ONE_LEFT], ["turn", 2]],
    },
    {
      label: "本轮新挂一条，停下报的是 idle，轮次事件随后才到",
      seed: {},
      steps: [["working", ONE_LEFT], ["idle", ONE_LEFT], ["turn", 2]],
    },
    {
      label: "本轮新挂一条，停下报的是 done，轮次事件随后才到",
      seed: {},
      steps: [["working", ONE_LEFT], ["done", ONE_LEFT], ["turn", 2]],
    },
  ])("$label", async ({ seed, steps }) => {
    const { herdr, clock, currentAgent, newReplyTransitions } = await startFixture(
      buildInitial({ turn: 1, status: { state: "done", app: "claude-code" }, records: { ...seed } }),
    );
    for (const step of steps) {
      clock.ms += 1_000;
      if (step[0] === "turn") {
        await herdr.emit("turn", "t1", { turn: step[1], state: "done" });
        continue;
      }
      await herdr.emit("status", "t1", {
        status: { state: step[0], app: "claude-code" }, records: step[1], reported: true, status_ms: clock.ms,
      });
    }
    expect(currentAgent().status).toBe("working");
    expect(newReplyTransitions).toEqual([]);
  });
});

it("看板已按常驻服务显示完成的终端，静默满一小时巡检不再判停住", async () => {
  // 终端的时间要跟看板的假时钟同一天，静默时长才算得对。
  const { board, herdr, clock, store, currentAgent } = await startFixture(
    buildInitial({ turn: 1, status: { state: "done", app: "claude-code" }, records: { dev: DEV_SERVER } }, createClock().ms),
  );
  for (const state of ["working", "done"] as const) {
    clock.ms += 1_000;
    await herdr.emit("status", "t1", {
      status: { state, app: "claude-code" }, records: { dev: DEV_SERVER }, reported: true, status_ms: clock.ms,
    });
    const current = herdr.terminals[0];
    if (current === undefined) throw new Error("expected terminal");
    herdr.terminals[0] = { ...current, status: { state, app: "claude-code" }, status_ms: clock.ms };
  }
  board.markAgentRead(currentAgent().id);
  expect(currentAgent().status).toBe("idle");

  clock.ms += 61 * 60_000;
  const judge = createBoardStallJudge({
    herdrClient: Object.assign(herdr, {
      readTerminalScreen: () => Promise.resolve({ text: "quiet prompt", complete: true, how: "plain" }),
    }),
    boardService: board,
    store,
    knownCommands: [],
    cpuProbe: {
      sample: (roots) => Promise.resolve(roots.map(() => ({ active: false, summary: "idle", processes: [] }))),
    },
    getOrchestration: () => Promise.resolve({ limits: { stallMinutes: 20, backgroundWaitMinutes: 60 } }),
    logger: createNoopLogger(),
    now: () => new Date(clock.ms),
  });
  await judge.runRound();
  expect(currentAgent().anomaly ?? null).toBeNull();
});
