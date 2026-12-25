// 不变式：只要终端自身报了停下（done 或 idle），但 records 里仍有未结束的后台任务在跑，看板状态、巡检静默等候与收人判忙就都仍算「在忙」（working / backgroundHold / background_task），绝不提前显示「待查看」（new_reply）或「完成」（idle）；只有终端状态可读且后台任务全部结束才算停下，状态缺失或屏幕不可读时一律按「未知 / 没查到」处理，绝不当成没有后台活。
import {
  AgentIdSchema,
  LOCAL_MACHINE_CODE,
  MachineCodeSchema,
  OTHER_PROJECT_SUMMARY,
  TerminalIdSchema,
  type AgentSummary,
} from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import type { HerdrStatus, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ProcessTreeCpuProbe } from "../adapters/process-cpu-probe.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { applyFactEventToTerminal } from "./board-helpers.ts";
import { projectLiveTerminal, type ResolvedMachineTarget } from "./board-reconciler.ts";
import { FakeHerdrClient, createClock, startBoard } from "./board-service-agent-writes-test-fixture.ts";
import { BoardStallJudgements } from "./board-stall-judgement.ts";
import { computeLiveAgentStatus, type ComputedAgentStatus } from "./status-calculator.ts";
import { inspectTerminals, type WatchdogTerminalSnapshot } from "./watchdog-engine.ts";
import { findMemberActivity } from "./work-group-member-activity.ts";

const MIN_MS = 60_000;
const BASE_MS = Date.parse("2026-12-24T10:00:00.000Z");
const FAKE_HOME = "/home/pat";
const FAKE_CWD = "/home/pat/workspace/meadow-app";
const REMOTE_CWD = "/srv/cedar/meadow-app";

const RUNNING_SUITE: HerdrStatus = {
  state: "working",
  app: "claude-code",
  title: "Run regression suite",
};
const ENDED_DONE: HerdrStatus = {
  state: "done",
  app: "claude-code",
  title: "Lint workspace",
};
const ENDED_ERROR: HerdrStatus = {
  state: "error",
  app: "claude-code",
  title: "Check types",
};

interface LiveStatusInput {
  readonly status: HerdrStatus | null | undefined;
  readonly records?: HerdrTerminal["records"];
  readonly reported: boolean;
  readonly turn: number;
  readonly readUpToTurn: number;
}

function judgeLiveStatus(input: LiveStatusInput): ComputedAgentStatus {
  return computeLiveAgentStatus(input);
}

function buildTerminal(patch: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: "t1",
    name: "lark-worker",
    parent: null,
    labels: {},
    argv: ["claude"],
    cwd: FAKE_CWD,
    state: "live",
    created_ms: BASE_MS - 60 * MIN_MS,
    title: "Tighten token expiry check",
    turn: 2,
    reported: true,
    pid: 4100,
    status: { state: "done", app: "claude-code" },
    status_ms: BASE_MS - 5 * MIN_MS,
    foreground: { pid: 4100, name: "claude", argv: ["claude"], cwd: FAKE_CWD },
    ...patch,
  };
}

const LOCAL_TARGET: ResolvedMachineTarget = {
  machineCode: LOCAL_MACHINE_CODE,
  hcMachineName: null,
  machineLabel: "meadow-mac",
  machineConnected: true,
};

const REMOTE_TARGET: ResolvedMachineTarget = {
  machineCode: MachineCodeSchema.parse("m2"),
  hcMachineName: "cedar-box",
  machineLabel: "cedar-box",
  machineConnected: true,
};

function projectSummaryOf(
  terminal: HerdrTerminal,
  options: { readonly readUpToTurn?: number; readonly remote?: boolean } = {},
): AgentSummary {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const target = options.remote === true ? REMOTE_TARGET : LOCAL_TARGET;
  const scoped = `${target.machineCode}:t1`;
  const agentId = AgentIdSchema.parse(scoped);
  const terminalId = TerminalIdSchema.parse(scoped);
  try {
    if (options.readUpToTurn !== undefined && options.readUpToTurn > 0) {
      store.upsertAgentRecord({
        agentId,
        terminalId,
        machineCode: target.machineCode,
        provider: "claude_code",
        crashedAt: null,
        crashExpiresAt: null,
        lastName: "lark-worker",
        readUpToTurn: options.readUpToTurn,
        updatedAt: new Date(BASE_MS).toISOString(),
      });
    }
    const outcome = projectLiveTerminal({
      terminal,
      machineInfo: target,
      agentId,
      terminalId,
      parentLabels: { parentTerminalId: null, roleLabel: null, groupLabel: null },
      provider: "claude_code",
      prevSummary: undefined,
      nowIso: new Date(BASE_MS).toISOString(),
      project: OTHER_PROJECT_SUMMARY,
      store,
      homeDir: FAKE_HOME,
    });
    if (outcome.action !== "publish") {
      throw new Error("expected live terminal to publish a summary");
    }
    return outcome.summary;
  } finally {
    store.close();
  }
}

const IDLE_CPU_PROBE: ProcessTreeCpuProbe = {
  sample: (roots) =>
    Promise.resolve(
      roots.map(() => ({ active: false, summary: "idle: 0% CPU", processes: [] })),
    ),
};

async function judgeWatchdog(
  snapshot: WatchdogTerminalSnapshot,
  screenResult: () => Promise<string> = () => Promise.resolve("quiet prompt"),
) {
  const [judgement] = await inspectTerminals({
    snapshots: [snapshot],
    probes: {
      readScreen: screenResult,
      cpu: IDLE_CPU_PROBE,
      screenDeadline: new AbortController().signal,
    },
    stallMinutes: 20,
    backgroundWaitMinutes: 60,
    nowMs: BASE_MS,
  });
  if (judgement === undefined) {
    throw new Error("expected a watchdog judgement");
  }
  return judgement;
}

const stopCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (stopCallbacks.length > 0) {
    await stopCallbacks.pop()?.();
  }
});

describe("终端报停下但后台任务记录仍在跑", () => {
  it.each<{
    readonly label: string;
    readonly state: "done" | "idle";
    readonly turn: number;
    readonly readUpToTurn: number;
    readonly records: NonNullable<HerdrTerminal["records"]>;
  }>([
    {
      label: "done 且交办人尚未查看，有一条后台任务在跑",
      state: "done",
      turn: 2,
      readUpToTurn: 0,
      records: { bg1: RUNNING_SUITE },
    },
    {
      label: "done 且交办人已查看过本轮，有一条后台任务在跑",
      state: "done",
      turn: 2,
      readUpToTurn: 2,
      records: { bg1: RUNNING_SUITE },
    },
    {
      label: "idle，有一条后台任务在跑",
      state: "idle",
      turn: 1,
      readUpToTurn: 1,
      records: { bg1: RUNNING_SUITE },
    },
    {
      label: "多条后台任务里两条已结束（done / error）、一条仍在 working",
      state: "done",
      turn: 3,
      readUpToTurn: 0,
      records: { doneTask: ENDED_DONE, failedTask: ENDED_ERROR, liveTask: RUNNING_SUITE },
    },
  ])("$label：纯状态计算与终端投影都算 working，不显示待查看或完成", ({ state, turn, readUpToTurn, records }) => {
    const computed = judgeLiveStatus({
      status: { state, app: "claude-code" },
      records,
      reported: true,
      turn,
      readUpToTurn,
    });
    expect(computed).toEqual({ status: "working", waitingKind: null });

    const summary = projectSummaryOf(
      buildTerminal({ status: { state, app: "claude-code" }, turn, records }),
      { readUpToTurn },
    );
    expect({ status: summary.status, waitingKind: summary.waitingKind }).toEqual({
      status: "working",
      waitingKind: null,
    });
  });

  it("远端电脑上的终端状态是 done 且带一条后台任务记录时，同样算 working", () => {
    const remoteTerminal = buildTerminal({
      address: "cedar-box/t1",
      cwd: REMOTE_CWD,
      foreground: { pid: 8200, name: "claude", argv: ["claude"], cwd: REMOTE_CWD },
      status: { state: "done", app: "claude-code" },
      records: { bgRemote: RUNNING_SUITE },
    });
    const summary = projectSummaryOf(remoteTerminal, { readUpToTurn: 0, remote: true });
    expect({
      machineCode: summary.machineCode,
      status: summary.status,
      waitingKind: summary.waitingKind,
    }).toEqual({
      machineCode: "m2",
      status: "working",
      waitingKind: null,
    });
  });
});

describe("后台任务结束后照常恢复完成或待查看", () => {
  it("最后一条后台任务结束、herdr-core 推来的 status 事件省略 records 字段时，清掉旧后台记录并按轮次算待查看或完成", () => {
    const whileRunning = buildTerminal({
      turn: 1,
      status: { state: "done", app: "claude-code" },
      records: { bg1: RUNNING_SUITE },
    });
    expect(projectSummaryOf(whileRunning, { readUpToTurn: 0 }).status).toBe("working");

    const afterDropped = applyFactEventToTerminal(whileRunning, {
      seq: 9,
      type: "status",
      terminal: "t1",
      data: {
        status: { state: "done", app: "claude-code" },
        reported: true,
        status_ms: BASE_MS,
      },
    });
    expect(afterDropped).not.toBeNull();
    if (afterDropped === null) {
      throw new Error("expected status event to return updated terminal");
    }
    expect(findMemberActivity(afterDropped), "省略 records 表示后台任务已清空").toBeNull();
    expect(projectSummaryOf(afterDropped, { readUpToTurn: 0 }).status).toBe("new_reply");
    expect(projectSummaryOf(afterDropped, { readUpToTurn: 1 }).status).toBe("idle");
  });

  it("records 里所有条目都已结束（done 或 error）时不再拦住待查看与完成", () => {
    const endedRecords = { first: ENDED_DONE, second: ENDED_ERROR };
    expect(
      judgeLiveStatus({
        status: { state: "done", app: "claude-code" },
        records: endedRecords,
        reported: true,
        turn: 2,
        readUpToTurn: 1,
      }),
    ).toEqual({ status: "new_reply", waitingKind: null });
    expect(
      judgeLiveStatus({
        status: { state: "done", app: "claude-code" },
        records: endedRecords,
        reported: true,
        turn: 2,
        readUpToTurn: 2,
      }),
    ).toEqual({ status: "idle", waitingKind: null });
  });
});

describe("等你、出错与没查到边界", () => {
  it("终端自身停在 blocked 或 error 时，即使后台任务仍在跑也保留等你或出错，不压成 working", () => {
    const activeRecords = { bg1: RUNNING_SUITE };
    expect(
      judgeLiveStatus({
        status: { state: "blocked", kind: "permission", app: "claude-code" },
        records: activeRecords,
        reported: true,
        turn: 2,
        readUpToTurn: 0,
      }),
    ).toEqual({ status: "waiting", waitingKind: "approval" });
    expect(
      judgeLiveStatus({
        status: { state: "blocked", kind: "question", app: "claude-code" },
        records: activeRecords,
        reported: true,
        turn: 2,
        readUpToTurn: 0,
      }),
    ).toEqual({ status: "waiting", waitingKind: "answer" });
    expect(
      judgeLiveStatus({
        status: { state: "error", app: "claude-code" },
        records: activeRecords,
        reported: true,
        turn: 2,
        readUpToTurn: 0,
      }),
    ).toEqual({ status: "error", waitingKind: null });
  });

  it("查不到状态时不把空 records 当成没有活：看板算 unreported、收人算 status_unknown、读屏失败的巡检 hasOwnBackground 为 null", async () => {
    expect(
      judgeLiveStatus({ status: null, records: {}, reported: true, turn: 2, readUpToTurn: 2 }),
    ).toEqual({ status: "unreported", waitingKind: null });
    expect(
      judgeLiveStatus({ status: undefined, reported: false, turn: 0, readUpToTurn: 0 }),
    ).toEqual({ status: "unreported", waitingKind: null });
    expect(findMemberActivity({ status: null, records: {} })?.kind).toBe("status_unknown");

    const unreadableClaude = buildTerminal({ status: { state: "done", app: "claude-code" } });
    const judgement = await judgeWatchdog(
      {
        terminal: unreadableClaude,
        aiProgram: "claude",
        lastActivityAtMs: BASE_MS - 30 * MIN_MS,
        activityUnread: false,
        waitingOn: null,
        onThisMachine: true,
      },
      () => Promise.reject(new Error("screen read timed out")),
    );
    expect(judgement.hasOwnBackground).toBeNull();
  });
});

describe("巡检与新一轮标题跟看板共用同一事实", () => {
  it("远端终端状态是 done 且有后台任务记录时：静默 30 分钟给出 own_background 等候说明，满 60 分钟判 silent_timeout 卡住", async () => {
    const remoteParked = buildTerminal({
      address: "cedar-box/t1",
      cwd: REMOTE_CWD,
      status: { state: "done", app: "claude-code" },
      records: { bg1: { state: "working", app: "claude-code", title: `Run checks in ${FAKE_HOME}/repo` } },
    });

    const atThirty = await judgeWatchdog({
      terminal: remoteParked,
      aiProgram: "claude",
      lastActivityAtMs: BASE_MS - 30 * MIN_MS,
      activityUnread: false,
      waitingOn: null,
      onThisMachine: false,
    });
    expect({
      verdict: atThirty.verdict,
      hasOwnBackground: atThirty.hasOwnBackground,
      backgroundHold: atThirty.backgroundHold,
    }).toEqual({
      verdict: "healthy",
      hasOwnBackground: true,
      backgroundHold: { names: ["Run checks in ~/repo"], count: null },
    });

    const lastIso = new Date(BASE_MS - 30 * MIN_MS).toISOString();
    const summary = projectSummaryOf(remoteParked, { remote: true });
    const stallJudgements = new BoardStallJudgements(20);
    stallJudgements.apply({
      stallMinutes: 20,
      verdicts: [
        {
          terminalId: summary.terminalId,
          lastActivityAtMs: Date.parse(lastIso),
          externalWait: false,
          reasonKind: atThirty.reasonKind,
          confirmNextRound: atThirty.confirmNextRound,
          eventKey: atThirty.eventKey,
          backgroundHold: atThirty.backgroundHold,
          hasOwnBackground: atThirty.hasOwnBackground,
        },
      ],
    });
    expect(stallJudgements.marksFor(summary, lastIso, null).waitingOn).toEqual({
      kind: "own_background",
      since: lastIso,
      names: ["Run checks in ~/repo"],
      count: null,
    });

    const atSixty = await judgeWatchdog({
      terminal: remoteParked,
      aiProgram: "claude",
      lastActivityAtMs: BASE_MS - 60 * MIN_MS,
      activityUnread: false,
      waitingOn: null,
      onThisMachine: false,
    });
    expect({
      verdict: atSixty.verdict,
      reasonKind: atSixty.reasonKind,
      actionKind: atSixty.actionKind,
    }).toEqual({
      verdict: "stuck",
      reasonKind: "silent_timeout",
      actionKind: "escalate_parent",
    });
  });

  it("后台任务还在跑、看板仍显示 working 时再派新一轮活：终端从 done 回到 working 且未换标题时，旧轮次标题立即清空不残留", async () => {
    const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
    const clock = createClock();
    const initial = buildTerminal({
      address: "t1",
      cwd: "/work/alpha",
      foreground: { pid: 4100, name: "claude", argv: ["claude"], cwd: "/work/alpha" },
      turn: 0,
      title: "Fix login redirect",
      status: { state: "working", app: "claude-code" },
      status_ms: clock.ms,
    });
    const herdr = new FakeHerdrClient([], [initial]);
    const board = await startBoard({ store, herdr, clock });
    stopCallbacks.push(async () => {
      await board.stop();
      store.close();
    });

    const currentAgent = (): AgentSummary => {
      const found = board.listAgents({ kind: "owner" }).projects.flatMap((p) => p.agents)[0];
      if (found === undefined) throw new Error("expected agent on board");
      return found;
    };

    expect({ status: currentAgent().status, activity: currentAgent().activity }).toEqual({
      status: "working",
      activity: "Fix login redirect",
    });

    clock.ms += 1_000;
    await herdr.emit("status", "t1", {
      status: { state: "done", app: "claude-code" },
      records: { bg1: RUNNING_SUITE },
      reported: true,
      status_ms: clock.ms,
    });
    await herdr.emit("turn", "t1", { turn: 1, state: "done" });
    expect(currentAgent().status, "后台还在跑，看板仍算 working").toBe("working");

    clock.ms += 1_000;
    await herdr.emit("status", "t1", {
      status: { state: "working", app: "claude-code", msg: "1 shell still running" },
      records: { bg1: RUNNING_SUITE },
      reported: true,
      status_ms: clock.ms,
    });
    expect(
      { status: currentAgent().status, activity: currentAgent().activity },
      "新一轮开始但标题未换，旧标题不应继续挂着",
    ).toEqual({
      status: "working",
      activity: null,
    });
  });
});
