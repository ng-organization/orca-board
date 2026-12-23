import { AgentIdSchema, TerminalIdSchema, type AgentSummary } from "@orca-board/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HerdrStatus, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { ActivityScene, closeScenes } from "./agent-activity-text-test-fixture.ts";
import { isTitleCurrent, rememberTitleRound } from "./agent-activity-text.ts";
import { FakeHerdrClient, createClock, startBoard } from "./board-service-agent-writes-test-fixture.ts";

// 验收测试从看板上看结果；这里只补它没走到的几种先后：没干过活就停着、终端重启、断线漏了事件，
// 新标题跟着新一轮的状态一起到，状态清空一下又接着干。

afterEach(closeScenes);

interface Step {
  readonly turn: number;
  readonly state: HerdrStatus["state"] | null;
  readonly title?: string;
}

function terminalAt(step: Step): HerdrTerminal {
  return {
    address: "t1", parent: null, labels: {}, argv: ["claude"], cwd: "/work/alpha", state: "live",
    created_ms: 0, title: step.title ?? "Fix login redirect", turn: step.turn, reported: true,
    status: step.state === null ? null : { state: step.state },
  };
}

function publishedSummary(): AgentSummary {
  return {
    id: AgentIdSchema.parse("m1:t1"), terminalId: TerminalIdSchema.parse("m1:t1"), machineCode: "m1",
    machineLabel: null, projectId: "other", name: "helper", parentTerminalId: null, roleLabel: null, groupLabel: null,
    provider: "claude_code", status: "idle", waitingKind: null, statusSince: "2026-12-23T00:00:00.000Z",
    activity: null, turnSeq: 0,
  };
}

/** 依次发布前面几步，返回最后一步时标题还算不算数。 */
function currentAfter(steps: readonly Step[]): boolean {
  let published: AgentSummary | undefined;
  let current = false;
  for (const step of steps) {
    const next = publishedSummary();
    current = isTitleCurrent(published, terminalAt(step));
    rememberTitleRound(published, next, terminalAt(step));
    published = next;
  }
  return current;
}

it.each<{ readonly name: string; readonly steps: readonly Step[]; readonly current: boolean }>([
  {
    name: "刚打开、还没干过活就停着，头一次开始干活不算新的一轮",
    steps: [{ turn: 0, state: "idle" }, { turn: 0, state: "working" }],
    current: true,
  },
  {
    name: "停下以后先等人再接着干，还是新的一轮",
    steps: [{ turn: 1, state: "done" }, { turn: 1, state: "blocked" }, { turn: 1, state: "working" }],
    current: false,
  },
  {
    name: "一直看着在干活，轮次却自己往前走了：中间漏了事件，不知道是哪一轮",
    steps: [{ turn: 0, state: "working" }, { turn: 1, state: "working" }],
    current: false,
  },
  {
    name: "漏了事件的那段里标题也变了，一样不知道是哪一轮",
    steps: [{ turn: 1, state: "done" }, { turn: 3, state: "done", title: "Write release notes" }],
    current: false,
  },
  {
    name: "程序把标题清空又报回同一个，不算变过",
    steps: [
      { turn: 1, state: "done" }, { turn: 1, state: "working" },
      { turn: 1, state: "working", title: "" }, { turn: 1, state: "working" },
    ],
    current: false,
  },
  {
    name: "终端重启、轮次从头数：按刚看到的终端算",
    steps: [{ turn: 5, state: "done" }, { turn: 0, state: "working" }],
    current: true,
  },
])("$name", ({ steps, current }) => {
  expect(currentAfter(steps)).toBe(current);
});

describe("标题在状态里和窗口上各有一份的程序", () => {
  const agy = (state: HerdrStatus["state"], title?: string): HerdrStatus => ({
    state, app: "antigravity", ...(title !== undefined ? { title } : {}),
  });

  async function openAfterFirstRound(): Promise<ActivityScene> {
    const scene = await ActivityScene.open({
      turn: 0, title: "Antigravity CLI · Fix login redirect", status: agy("working", "Fix login redirect"),
    });
    await scene.report(agy("done", "Fix login redirect"));
    return scene;
  }

  it("新一轮的状态带着新标题到、窗口标题后变：一到就显示新标题", async () => {
    const scene = await openAfterFirstRound();
    await scene.report(agy("working", "Write release notes"));
    expect(scene.line()).toBe("Write release notes");
    await scene.retitle("Antigravity CLI · Write release notes");
    expect(scene.line()).toBe("Write release notes");
  });

  it("窗口标题先变、新一轮的状态带着新标题后到：也显示新标题", async () => {
    const scene = await openAfterFirstRound();
    await scene.retitle("Antigravity CLI · Write release notes");
    await scene.report(agy("working", "Write release notes"));
    expect(scene.line()).toBe("Write release notes");
  });

  it("中间漏了几轮的，带着新标题也不知道是哪一轮，留空", async () => {
    const scene = await openAfterFirstRound();
    await scene.reconnectWith({
      turn: 3, title: "Antigravity CLI · Write release notes", status: agy("working", "Write release notes"),
    });
    expect(scene.line()).toBeNull();
  });

  it.each([
    { name: "干着活", state: "working" as const },
    { name: "停着", state: "done" as const },
  ])("$name，窗口标题先变、状态里还是过时的那个：留空，等状态也换了才显示", async ({ state }) => {
    const scene = await openAfterFirstRound();
    await scene.report(agy("working", "Fix login redirect"));
    await scene.report(agy(state, "Fix login redirect"));
    await scene.retitle("Antigravity CLI · Write release notes");
    expect(scene.line()).toBeNull();
    await scene.report(agy(state, "Write release notes"));
    expect(scene.line()).toBe("Write release notes");
  });

  it("刚看到的老终端，新一轮里状态头一次报标题：不算变过，留空", async () => {
    const scene = await ActivityScene.open({
      turn: 5, title: "Antigravity CLI · Fix login redirect", status: agy("done"),
    });
    await scene.report(agy("working", "Fix login redirect"));
    expect(scene.line()).toBeNull();
  });
});

describe("干着活状态清空一下，又接着干", () => {
  afterEach(() => { vi.useRealTimers(); });

  // 清空后有 1 秒宽限，这段里看板不发布。宽限内就接着干的，看板只看到轮次多了一，
  // 跟漏了一整轮分不开，所以留空；标题再变就恢复。
  it.each([
    { name: "宽限内接着干：分不清是不是漏了一轮，留空", waitMs: 50, shown: null },
    { name: "过了宽限才接着干：看得出还是这一轮，标题还在", waitMs: 1_300, shown: "Fix login redirect" },
  ])("$name", async ({ waitMs, shown }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const status: HerdrStatus = { state: "working", app: "claude-code" };
    const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
    const herdr = new FakeHerdrClient([], [{ ...terminalAt({ turn: 0, state: "working" }), status }]);
    const board = await startBoard({ store, herdr, clock: createClock() });
    const line = (): string | null | undefined =>
      board.listAgents({ kind: "owner" }).projects.flatMap((project) => project.agents)[0]?.activity;
    try {
      expect(line()).toBe("Fix login redirect");
      await herdr.emit("status", "t1", { status: null, reported: true });
      await herdr.emit("turn", "t1", { turn: 1, state: null });
      await vi.advanceTimersByTimeAsync(waitMs);
      await herdr.emit("status", "t1", { status, reported: true });
      expect(line()).toBe(shown);
      await herdr.emit("title", "t1", { title: "Write release notes" });
      expect(line()).toBe("Write release notes");
    } finally {
      await board.stop();
      store.close();
    }
  });
});
