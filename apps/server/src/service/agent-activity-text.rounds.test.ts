import { AgentIdSchema, TerminalIdSchema, type AgentSummary } from "@orca-board/contract";
import { expect, it } from "vitest";
import type { HerdrStatus, HerdrTerminal } from "../adapters/herdr-types.ts";
import { isTitleCurrent, rememberTitleRound } from "./agent-activity-text.ts";

// 验收测试从看板上看结果；这里只补它没走到的几种先后：没干过活就停着、终端重启、断线漏了事件。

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
    name: "状态清空一下又接着干，不算新的一轮",
    steps: [{ turn: 0, state: "working" }, { turn: 0, state: null }, { turn: 1, state: null }, { turn: 1, state: "working" }],
    current: true,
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
