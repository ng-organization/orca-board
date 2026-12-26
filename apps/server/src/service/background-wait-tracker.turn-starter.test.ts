import { appendFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentIdSchema,
  ConversationSessionIdSchema,
  deriveLocalProjectId,
  type AgentSummary,
} from "@orca-board/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClaudeTurnStarterObservation } from "../adapters/claude-turn-starter.ts";
import type { HerdrStatus, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { BackgroundWaitTracker } from "./background-wait-tracker.ts";
import { FakeHerdrClient, createClock } from "./board-service-agent-writes-test-fixture.ts";
import { createBoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";

const AGENT = AgentIdSchema.parse("m1:t1");
const WAIT_REC: HerdrStatus = { state: "working", app: "claude-code", title: "wait next" };
const WAIT_ONLY: Readonly<Record<string, HerdrStatus>> = { wait: WAIT_REC };
const NONE: Readonly<Record<string, HerdrStatus>> = {};

function term(
  state: "working" | "done" | "idle",
  records: Readonly<Record<string, HerdrStatus>>,
): Pick<HerdrTerminal, "status" | "records"> {
  return { status: { state, app: "claude-code" }, records };
}

function starter(
  kind: ClaudeTurnStarterObservation["starter"],
  byteOffset: number,
  inode = "1:1",
): ClaudeTurnStarterObservation {
  return { starter: kind, inode, byteOffset };
}

describe("BackgroundWaitTracker 起头区分 (#1998)", () => {
  it("首次停下即使看到人发话仍从严算在等（保留 #1378 启动语义）", () => {
    const tracker = new BackgroundWaitTracker();
    expect(tracker.evaluate(AGENT, term("done", WAIT_ONLY), starter("human", 100))).toBe(true);
    expect(tracker.hasPendingHumanCheck(AGENT)).toBe(false);
  });

  it("人发话后新挂后台等候停下：起头已到则当场放行，晚到则在重判时放行", () => {
    const immediate = new BackgroundWaitTracker();
    immediate.evaluate(AGENT, term("idle", NONE), starter("human", 0));
    immediate.evaluate(AGENT, term("working", NONE), starter("human", 0));
    expect(immediate.evaluate(AGENT, term("done", WAIT_ONLY), starter("human", 200))).toBe(false);
    expect(immediate.hasPendingHumanCheck(AGENT)).toBe(false);

    const delayed = new BackgroundWaitTracker();
    delayed.evaluate(AGENT, term("idle", NONE), starter("human", 0));
    delayed.evaluate(AGENT, term("working", NONE), starter("human", 0));
    expect(delayed.evaluate(AGENT, term("done", WAIT_ONLY), starter("human", 0))).toBe(true);
    expect(delayed.hasPendingHumanCheck(AGENT)).toBe(true);
    expect(delayed.evaluate(AGENT, term("done", WAIT_ONLY), starter("human", 200))).toBe(false);
    expect(delayed.hasPendingHumanCheck(AGENT)).toBe(false);
  });

  it("后台通知或 AI 转发消息起头保持在等，并清掉待重判，之后停着时新来人话也不误放行上一轮", () => {
    for (const nonHuman of ["background", "relayed"] as const) {
      const tracker = new BackgroundWaitTracker();
      tracker.evaluate(AGENT, term("idle", NONE), starter("human", 0));
      tracker.evaluate(AGENT, term("working", NONE), starter("human", 0));
      expect(tracker.evaluate(AGENT, term("done", WAIT_ONLY), starter("human", 0))).toBe(true);
      expect(tracker.hasPendingHumanCheck(AGENT)).toBe(true);
      expect(tracker.evaluate(AGENT, term("done", WAIT_ONLY), starter(nonHuman, 200))).toBe(true);
      expect(tracker.hasPendingHumanCheck(AGENT)).toBe(false);
      expect(tracker.evaluate(AGENT, term("done", WAIT_ONLY), starter("human", 400))).toBe(true);
    }
  });

  it("未传 turnStarter 或读不到起头时保持从严，不挂待重判标志", () => {
    const omitted = new BackgroundWaitTracker();
    omitted.evaluate(AGENT, term("idle", NONE));
    omitted.evaluate(AGENT, term("working", NONE));
    expect(omitted.evaluate(AGENT, term("done", WAIT_ONLY))).toBe(true);
    expect(omitted.hasPendingHumanCheck(AGENT)).toBe(false);

    const unread = new BackgroundWaitTracker();
    unread.evaluate(AGENT, term("idle", NONE), null);
    unread.evaluate(AGENT, term("working", NONE), null);
    expect(unread.evaluate(AGENT, term("done", WAIT_ONLY), null)).toBe(true);
    expect(unread.evaluate(AGENT, term("done", WAIT_ONLY), starter("human", 200))).toBe(true);
  });

  it("observeStarter 只在停着且没基线时种下基线，working 期间不吞掉新起头", () => {
    const tracker = new BackgroundWaitTracker();
    tracker.evaluate(AGENT, term("idle", NONE), null);
    tracker.observeStarter(AGENT, starter("human", 10));
    tracker.evaluate(AGENT, term("working", NONE), null);
    tracker.observeStarter(AGENT, starter("human", 200));
    expect(tracker.evaluate(AGENT, term("done", WAIT_ONLY), starter("human", 200))).toBe(false);
  });

  it("换了 inode（新会话文件）且是人发话时算新起头放行", () => {
    const tracker = new BackgroundWaitTracker();
    tracker.evaluate(AGENT, term("idle", NONE), starter("human", 500, "1:1"));
    tracker.evaluate(AGENT, term("working", NONE), starter("human", 500, "1:1"));
    expect(tracker.evaluate(AGENT, term("done", WAIT_ONLY), starter("human", 0, "1:2"))).toBe(false);
  });
});

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function appendJsonLine(filePath: string, record: Readonly<Record<string, unknown>>): void {
  appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
}

function buildClaudeTerminal(cwd: string, nowMs: number): HerdrTerminal {
  return {
    address: "t1",
    name: "liaison-unit",
    parent: null,
    labels: { "herdr.seen": "1" },
    argv: ["claude"],
    cwd,
    state: "live",
    created_ms: nowMs - 60_000,
    title: "Wait",
    turn: 1,
    reported: true,
    pid: process.pid,
    status: { state: "done", app: "claude-code" },
    status_ms: nowMs - 20_000,
    foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd },
  };
}

async function startBoardWithTranscript(locate: (filePath: string) => "located" | "empty" | "fail") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-turn-starter-unit-")));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  const filePath = join(root, "session.jsonl");
  const clock = createClock();
  appendJsonLine(filePath, { type: "user", timestamp: new Date(clock.ms - 30_000).toISOString(), message: { role: "user", content: "开始等候" } });
  appendJsonLine(filePath, { type: "assistant", timestamp: new Date(clock.ms - 25_000).toISOString(), message: { role: "assistant", content: "就绪" } });

  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const herdr = new FakeHerdrClient([], [buildClaudeTerminal(root, clock.ms)]);
  const sessionId = ConversationSessionIdSchema.parse("550e8400-e29b-41d4-a716-446655441999");
  const board = createBoardService({
    herdrClient: herdr,
    projectResolver: {
      resolveProject: ({ machineCode, cwd }) => Promise.resolve({ kind: "local", id: deriveLocalProjectId(machineCode, cwd), machineCode, name: "app" }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    store,
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 200, retentionMaxHours: 24, now: () => new Date(clock.ms) }),
    logger: createNoopLogger(),
    sessionLocator: {
      locate: () => {
        const mode = locate(filePath);
        if (mode === "empty") return Promise.resolve({ kind: "empty" });
        if (mode === "fail") return Promise.reject(new Error("remote read failed"));
        return Promise.resolve({
          kind: "located",
          session: { provider: "claude_code", sessionId, filePath, fullFilePath: null, fileExists: true },
        });
      },
    },
    activityThrottleMs: 0,
    crashedAgentRetentionHours: 24,
    machinePollIntervalMs: 60_000,
    now: () => new Date(clock.ms),
  });
  cleanups.push(async () => { await board.stop(); store.close(); });
  await board.start();
  const currentAgent = (): AgentSummary => {
    const found = board.listAgents({ kind: "owner" }).projects.flatMap((p) => p.agents)[0];
    if (found === undefined) throw new Error("expected agent");
    return found;
  };
  return { board, herdr, clock, filePath, currentAgent };
}

describe("看板联动：AI 转发与读不到对话记录均从严", () => {
  it("带 <hc from=...> 外壳的 AI 消息起头、答完新挂后台等候：保持 working", async () => {
    const { board, herdr, clock, filePath, currentAgent } = await startBoardWithTranscript(() => "located");
    expect(currentAgent().status).toBe("idle");
    await board.pollMachinesOnce();

    clock.ms += 1_000;
    appendJsonLine(filePath, {
      type: "user",
      timestamp: new Date(clock.ms).toISOString(),
      message: { role: "user", content: '<hc from="t3 lead">请跑回归测试</hc>' },
    });
    await herdr.emit("status", "t1", { status: { state: "working", app: "claude-code" }, reported: true, status_ms: clock.ms });
    clock.ms += 1_000;
    appendJsonLine(filePath, {
      type: "assistant",
      timestamp: new Date(clock.ms).toISOString(),
      message: { role: "assistant", content: "在跑" },
    });
    await herdr.emit("status", "t1", {
      status: { state: "done", app: "claude-code" },
      records: WAIT_ONLY,
      reported: true,
      status_ms: clock.ms,
    });
    await board.pollMachinesOnce();
    await vi.waitFor(() => {
      expect(currentAgent().status).toBe("working");
    });
  });

  it.each(["empty", "fail"] as const)("对话定位不到或读取失败（%s）：不卡状态更新，保持从严 working", async (mode) => {
    const { board, herdr, clock, filePath, currentAgent } = await startBoardWithTranscript(() => mode);
    expect(currentAgent().status).toBe("idle");
    clock.ms += 1_000;
    appendJsonLine(filePath, {
      type: "user",
      timestamp: new Date(clock.ms).toISOString(),
      message: { role: "user", content: "进度怎么样？" },
    });
    await herdr.emit("status", "t1", { status: { state: "working", app: "claude-code" }, reported: true, status_ms: clock.ms });
    expect(currentAgent().status).toBe("working");
    clock.ms += 1_000;
    await herdr.emit("status", "t1", {
      status: { state: "done", app: "claude-code" },
      records: WAIT_ONLY,
      reported: true,
      status_ms: clock.ms,
    });
    await board.pollMachinesOnce();
    expect(currentAgent().status).toBe("working");
  });
});
