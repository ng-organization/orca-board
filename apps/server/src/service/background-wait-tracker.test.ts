// Rule #5 tests: persistent background commands (such as dev servers) must not keep the board
// stuck on `working` across unrelated completed rounds, while commands that started after the
// previous stop or woke the AI by finishing still count as waiting. Reclamation stays strict.
import type { AgentSummary } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import type { HerdrStatus, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { FakeHerdrClient, createClock, startBoard } from "./board-service-agent-writes-test-fixture.ts";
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
  return { board, herdr, clock, currentAgent, newReplyTransitions };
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
