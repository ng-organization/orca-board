import {
  AgentIdSchema,
  LOCAL_MACHINE_CODE,
  OTHER_PROJECT_SUMMARY,
  TerminalIdSchema,
  type AgentSummary,
  type ProjectSummary,
} from "@orca-board/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import {
  createAgentRecordWriteProbe,
  type AgentRecordWriteProbe,
} from "./agent-record-write-probe-test-fixture.ts";
import { HERDR_SEEN_LABEL, HERDR_WHERE_LABEL, ORCA_NAME_LABEL } from "./board-helpers.ts";
import { projectFinishedTerminal, projectLiveTerminal } from "./board-reconciler.ts";

// #1109 验收 1（单元）：同一个活跃终端连续收到纯活动 / 尺寸 / 标题 / foreground 进程变化时，agent_records
// 只在首次登记、或项目 / 名称 / 已读轮次 / 崩溃状态真正变化时写库。
// 从外面看：连续调用已导出的 projectLiveTerminal（每次给新的 nowIso），在真实临时 SQLite 文件上用触发器
// 数这一行被写了几次、看 updated_at 有没有被刷新；不管跳过写库放在 projectLiveTerminal 还是
// SqliteStorage.upsertAgentRecord。

const T0_MS = Date.parse("2026-12-21T08:00:00.000Z");
const AGENT_ID = AgentIdSchema.parse("m1:t5");
const TERMINAL_ID = TerminalIdSchema.parse("m1:t5");
const MACHINE = { machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineConnected: true } as const;
const PARENT_LABELS = { parentTerminalId: null, roleLabel: null, groupLabel: null } as const;
const ALPHA: ProjectSummary = {
  kind: "local", id: "local:m1:aaaaaaaaaaaaaaaa", machineCode: LOCAL_MACHINE_CODE, name: "alpha",
};
const BETA: ProjectSummary = {
  kind: "local", id: "local:m1:bbbbbbbbbbbbbbbb", machineCode: LOCAL_MACHINE_CODE, name: "beta",
};

function liveTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: "t5", name: null, parent: null,
    labels: { [HERDR_WHERE_LABEL]: "修登录页", [HERDR_SEEN_LABEL]: "2" },
    argv: ["claude"], cwd: "/work/alpha", state: "live", created_ms: T0_MS - 600_000, title: "claude",
    cols: 120, rows: 40, turn: 3, reported: true,
    status: { state: "done", app: "claude-code", msg: "等待指示" }, status_ms: T0_MS - 1_000,
    foreground: { pid: 4001, name: "claude", argv: ["claude"], cwd: "/work/alpha" },
    ...overrides,
  };
}

function working(msg: string): Pick<HerdrTerminal, "status"> {
  return { status: { state: "working", app: "claude-code", msg } };
}

function doneWith(msg: string): Pick<HerdrTerminal, "status"> {
  return { status: { state: "done", app: "claude-code", msg } };
}

interface LiveFeed {
  /** 把终端最新的样子交给 projectLiveTerminal，时间每次往后走 1 秒。 */
  readonly push: (terminal: HerdrTerminal, project?: ProjectSummary) => AgentSummary;
  readonly lastNowIso: () => string;
}

function createLiveFeed(probe: AgentRecordWriteProbe): LiveFeed {
  let prevSummary: AgentSummary | undefined;
  let tick = 0;
  let nowIso = new Date(T0_MS).toISOString();
  return {
    push: (terminal, project = ALPHA) => {
      tick += 1;
      nowIso = new Date(T0_MS + tick * 1_000).toISOString();
      const outcome = projectLiveTerminal({
        terminal, machineInfo: MACHINE, agentId: AGENT_ID, terminalId: TERMINAL_ID,
        parentLabels: PARENT_LABELS, provider: "claude_code", prevSummary, nowIso, project,
        store: probe.store,
      });
      if (outcome.action !== "publish") throw new Error(`expected a published row, got ${outcome.action}`);
      prevSummary = outcome.summary;
      return outcome.summary;
    },
    lastNowIso: () => nowIso,
  };
}

function markReadInStore(probe: AgentRecordWriteProbe, upToTurn: number): void {
  probe.store.updateAgentReadUpToTurn(AGENT_ID, upToTurn, new Date(T0_MS + 500).toISOString());
}

let probe: AgentRecordWriteProbe;

beforeEach(() => {
  probe = createAgentRecordWriteProbe();
});

afterEach(() => {
  probe.store.close();
  probe.dispose();
});

describe("#1109 验收 1（单元）同一活跃终端的纯 activity / size 等事件不写 agent_records", () => {
  it("首次登记写 1 次；之后多条纯 activity 事件（status.msg / status_ms 变化）写 0 次，updated_at 停在首次登记时", () => {
    const feed = createLiveFeed(probe);
    feed.push(liveTerminal(working("开始")));
    expect(probe.writesFor(AGENT_ID), "首次登记写 1 次").toBe(1);
    const registeredAt = feed.lastNowIso();
    expect(probe.updatedAtOf(AGENT_ID)).toBe(registeredAt);

    for (let i = 1; i <= 5; i += 1) {
      const summary = feed.push(liveTerminal({ ...working(`第 ${String(i)} 步`), status_ms: T0_MS + i * 500 }));
      expect(summary.activity, "活动文字照常更新").toBe(`第 ${String(i)} 步`);
    }
    expect(probe.writesFor(AGENT_ID), "纯 activity 事件不写库").toBe(1);
    expect(probe.updatedAtOf(AGENT_ID), "updated_at 没被刷新").toBe(registeredAt);
  });

  it("多条尺寸（cols/rows）、标题、foreground 进程 pid 变化事件写 0 次，updated_at 停在首次登记时", () => {
    const feed = createLiveFeed(probe);
    feed.push(liveTerminal(working("开始")));
    const registeredAt = feed.lastNowIso();

    for (const [cols, rows] of [[100, 30], [160, 50], [80, 24]] as const) {
      feed.push(liveTerminal({ ...working("开始"), cols, rows }));
    }
    for (const title of ["claude · 编辑 a.ts", "claude · 跑测试"]) {
      feed.push(liveTerminal({ ...working("开始"), title }));
    }
    for (const pid of [4002, 4003]) {
      feed.push(liveTerminal({
        ...working("开始"), foreground: { pid, name: "claude", argv: ["claude"], cwd: "/work/alpha" },
      }));
    }
    expect(probe.writesFor(AGENT_ID), "尺寸 / 标题 / foreground 进程变化不写库").toBe(1);
    expect(probe.updatedAtOf(AGENT_ID), "updated_at 没被刷新").toBe(registeredAt);
  });

});

describe("#1109 验收 1（单元）已读轮次实际没变的事件不写 agent_records", () => {
  it("终端没有 herdr.seen 标签、已读轮次只记在库里时，纯 activity 事件写 0 次，状态照库里的已读轮次算", () => {
    const feed = createLiveFeed(probe);
    const noSeenLabel = { [HERDR_WHERE_LABEL]: "修登录页" };
    expect(feed.push(liveTerminal({ labels: noSeenLabel })).status, "第 3 轮没读过").toBe("new_reply");
    markReadInStore(probe, 3);
    const writesAfterRead = probe.writesFor(AGENT_ID);

    for (let i = 1; i <= 3; i += 1) {
      const summary = feed.push(liveTerminal({ labels: noSeenLabel, ...doneWith(`回复摘要 ${String(i)}`) }));
      expect(summary.status, "已读轮次取库里的 3，不因跳过写库而丢").toBe("idle");
    }
    expect(probe.writesFor(AGENT_ID), "纯 activity 事件不写库").toBe(writesAfterRead);
    expect(probe.store.getAgentRecord(AGENT_ID)?.readUpToTurn).toBe(3);
  });

  it("herdr.seen 不变、或比库里已读轮次小：MAX 之后已读轮次没变，写 0 次，状态仍按库里较大的已读轮次算", () => {
    const feed = createLiveFeed(probe);
    const labelsWithSeen = (seen: string) => ({ [HERDR_WHERE_LABEL]: "修登录页", [HERDR_SEEN_LABEL]: seen });
    expect(feed.push(liveTerminal({ labels: labelsWithSeen("2"), turn: 4 })).status).toBe("new_reply");
    feed.push(liveTerminal({ labels: labelsWithSeen("2"), turn: 4, ...doneWith("同一个 seen") }));
    expect(probe.writesFor(AGENT_ID), "herdr.seen 不变不写库").toBe(1);

    markReadInStore(probe, 4);
    const writesAfterRead = probe.writesFor(AGENT_ID);
    for (const seen of ["2", "3", "1"]) {
      const summary = feed.push(liveTerminal({ labels: labelsWithSeen(seen), turn: 4, ...doneWith(`seen=${seen}`) }));
      expect(summary.status, `herdr.seen=${seen} 比库里的 4 小，仍按 4 算已读`).toBe("idle");
    }
    expect(probe.writesFor(AGENT_ID), "herdr.seen 比库里已读轮次小不写库").toBe(writesAfterRead);
    expect(probe.store.getAgentRecord(AGENT_ID)?.readUpToTurn).toBe(4);
  });
});

describe("#1109 验收 1（单元）项目真正变化时照常写库", () => {
  it.each([
    { label: "项目 id 变了（挪到另一个项目）", nextProject: BETA },
    { label: "项目名变了（同一个项目 id）", nextProject: { ...ALPHA, name: "alpha-renamed" } },
    { label: "项目类别变了（落到「其他」）", nextProject: OTHER_PROJECT_SUMMARY },
  ])("$label：写库并记下新项目；之后同一项目下的纯 activity 事件不再写", ({ nextProject }) => {
    const feed = createLiveFeed(probe);
    feed.push(liveTerminal(working("开始")));
    const writesBefore = probe.writesFor(AGENT_ID);

    feed.push(liveTerminal(working("换项目")), nextProject);
    expect(probe.writesFor(AGENT_ID), "项目变了要写库").toBeGreaterThan(writesBefore);
    expect(probe.store.getAgentRecord(AGENT_ID)).toMatchObject({
      lastProjectId: nextProject.id, lastProjectKind: nextProject.kind, lastProjectName: nextProject.name,
    });
    expect(probe.updatedAtOf(AGENT_ID)).toBe(feed.lastNowIso());

    const writesAfterChange = probe.writesFor(AGENT_ID);
    feed.push(liveTerminal(working("又一步")), nextProject);
    feed.push(liveTerminal({ ...working("再一步"), cols: 90, rows: 30 }), nextProject);
    expect(probe.writesFor(AGENT_ID), "项目稳定后纯 activity 不写库").toBe(writesAfterChange);
  });

});

describe("#1109 验收 1（单元）名称真正变化时照常写库", () => {
  it.each([
    {
      label: "where 标签变了",
      before: { labels: { [HERDR_WHERE_LABEL]: "修登录页" } },
      after: { labels: { [HERDR_WHERE_LABEL]: "改首页" } },
      expectedName: "改首页",
    },
    {
      label: "加了手动名 orca.name",
      before: { labels: { [HERDR_WHERE_LABEL]: "修登录页" } },
      after: { labels: { [HERDR_WHERE_LABEL]: "修登录页", [ORCA_NAME_LABEL]: "我起的名" } },
      expectedName: "我起的名",
    },
    {
      label: "terminal.name 变了（没有 where 标签）",
      before: { labels: {}, name: "ai-alpha" },
      after: { labels: {}, name: "ai-beta" },
      expectedName: "ai-beta",
    },
  ])("名称变化（$label）：写库并记下新名字；之后纯 activity 事件不再写", ({ before, after, expectedName }) => {
    const feed = createLiveFeed(probe);
    feed.push(liveTerminal({ ...before, ...working("开始") }));
    const writesBefore = probe.writesFor(AGENT_ID);

    expect(feed.push(liveTerminal({ ...after, ...working("改名") })).name).toBe(expectedName);
    expect(probe.writesFor(AGENT_ID), "名称变了要写库").toBeGreaterThan(writesBefore);
    expect(probe.store.getAgentRecord(AGENT_ID)?.lastName).toBe(expectedName);
    expect(probe.updatedAtOf(AGENT_ID)).toBe(feed.lastNowIso());

    const writesAfterChange = probe.writesFor(AGENT_ID);
    feed.push(liveTerminal({ ...after, ...working("又一步") }));
    expect(probe.writesFor(AGENT_ID), "名称稳定后纯 activity 不写库").toBe(writesAfterChange);
  });

});

describe("#1109 验收 1（单元）已读轮次、崩溃状态真正变化时照常写库", () => {
  it("已读轮次真正变大（herdr.seen 2 → 3）：写库，库里 read_up_to_turn 跟着变大，状态变为已读", () => {
    const feed = createLiveFeed(probe);
    expect(feed.push(liveTerminal()).status, "seen=2、第 3 轮未读").toBe("new_reply");
    const writesBefore = probe.writesFor(AGENT_ID);

    const read = feed.push(liveTerminal({ labels: { [HERDR_WHERE_LABEL]: "修登录页", [HERDR_SEEN_LABEL]: "3" } }));
    expect(read.status).toBe("idle");
    expect(probe.writesFor(AGENT_ID), "已读轮次变大要写库").toBeGreaterThan(writesBefore);
    expect(probe.store.getAgentRecord(AGENT_ID)?.readUpToTurn).toBe(3);
    expect(probe.updatedAtOf(AGENT_ID)).toBe(feed.lastNowIso());

    const writesAfterChange = probe.writesFor(AGENT_ID);
    feed.push(liveTerminal({
      labels: { [HERDR_WHERE_LABEL]: "修登录页", [HERDR_SEEN_LABEL]: "3" }, ...doneWith("读完之后"),
    }));
    expect(probe.writesFor(AGENT_ID), "已读轮次稳定后纯 activity 不写库").toBe(writesAfterChange);
  });

  it("崩溃状态变化：留着的崩溃记录在终端重新活跃时清掉 crashedAt / crashExpiresAt 并写库", () => {
    const crashed: HerdrTerminal = {
      ...liveTerminal(), state: "finished", finished_ms: T0_MS - 30_000, exit_code: 1, signal: null,
      reason: "exited", status: null, status_ms: null, foreground: null,
    };
    const crashOutcome = projectFinishedTerminal({
      terminal: crashed, machineInfo: MACHINE, agentId: AGENT_ID, terminalId: TERMINAL_ID,
      parentLabels: PARENT_LABELS, provider: "claude_code", nowDate: new Date(T0_MS),
      crashedAgentRetentionHours: 24, project: ALPHA, store: probe.store,
    });
    expect(crashOutcome.action, "异常退出留着崩溃记录").toBe("publish");
    expect(probe.store.getAgentRecord(AGENT_ID)?.crashedAt).not.toBeNull();
    const writesBefore = probe.writesFor(AGENT_ID);

    const feed = createLiveFeed(probe);
    feed.push(liveTerminal());
    expect(probe.writesFor(AGENT_ID), "崩溃状态清零要写库").toBeGreaterThan(writesBefore);
    expect(probe.store.getAgentRecord(AGENT_ID)).toMatchObject({ crashedAt: null, crashExpiresAt: null });
    expect(probe.updatedAtOf(AGENT_ID)).toBe(feed.lastNowIso());

    const writesAfterChange = probe.writesFor(AGENT_ID);
    feed.push(liveTerminal(working("恢复后第 1 步")));
    feed.push(liveTerminal({ ...working("恢复后第 2 步"), cols: 90, rows: 30 }));
    expect(probe.writesFor(AGENT_ID), "恢复活跃后纯 activity 不写库").toBe(writesAfterChange);
  });
});
