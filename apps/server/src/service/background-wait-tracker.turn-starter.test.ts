import { AgentIdSchema, ConversationSessionIdSchema, LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import type { ClaudeTurnStarterObservation } from "../adapters/claude-turn-starter.ts";
import type { HerdrStatus, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { BackgroundWaitTracker } from "./background-wait-tracker.ts";
import {
  WAIT_REC,
  appendJsonLine,
  runTurnStarterCleanups,
  startBoardWithTranscript,
} from "./background-wait-turn-starter-test-fixture.ts";
import { BoardConversationActivityProbe } from "./board-conversation-activity.ts";
import { FakeHerdrClient } from "./board-service-agent-writes-test-fixture.ts";

const AGENT = AgentIdSchema.parse("m1:t1");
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

  it("无基线恢复时先种下基线不死锁，确认新会话无文件时首轮直接放行", () => {
    const recovered = new BackgroundWaitTracker();
    recovered.evaluate(AGENT, term("idle", NONE), null);
    recovered.evaluate(AGENT, term("working", NONE), null);
    expect(recovered.evaluate(AGENT, term("done", WAIT_ONLY), starter("human", 100))).toBe(true);
    expect(recovered.hasPendingHumanCheck(AGENT)).toBe(false);
    recovered.evaluate(AGENT, term("working", WAIT_ONLY), starter("human", 100));
    expect(recovered.evaluate(AGENT, term("done", { wait2: WAIT_REC }), starter("human", 260))).toBe(false);

    const newSession = new BackgroundWaitTracker();
    newSession.evaluate(AGENT, term("idle", NONE), null);
    newSession.observeNoTranscript(AGENT);
    newSession.evaluate(AGENT, term("working", NONE), null);
    expect(newSession.evaluate(AGENT, term("done", WAIT_ONLY), starter("human", 0))).toBe(false);
  });

  it("待重判期间读到后台通知和未答复新人话时，只结算后台并保留新人话给下一轮", () => {
    const tracker = new BackgroundWaitTracker();
    tracker.evaluate(AGENT, term("idle", NONE), starter("human", 0));
    tracker.evaluate(AGENT, term("working", NONE), starter("human", 0));
    expect(tracker.evaluate(AGENT, term("done", WAIT_ONLY), null)).toBe(true);
    expect(tracker.hasPendingHumanCheck(AGENT)).toBe(true);
    const mixed: ClaudeTurnStarterObservation = {
      starter: "human",
      inode: "1:1",
      byteOffset: 400,
      hasAssistantAfter: false,
      answeredHumanByteOffset: 0,
      answeredNonHumanByteOffset: 200,
      lastNonHumanByteOffset: 200,
    };
    expect(tracker.evaluate(AGENT, term("done", WAIT_ONLY), mixed)).toBe(true);
    expect(tracker.hasPendingHumanCheck(AGENT)).toBe(false);
    tracker.evaluate(AGENT, term("working", WAIT_ONLY), mixed);
    const answered: ClaudeTurnStarterObservation = {
      ...mixed,
      hasAssistantAfter: true,
      answeredHumanByteOffset: 400,
    };
    expect(tracker.evaluate(AGENT, term("done", { wait2: WAIT_REC }), answered)).toBe(false);
  });
});

afterEach(runTurnStarterCleanups);

describe("看板联动：读不到对话记录从严", () => {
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

  it("statFile 与 readTail 之间文件变长时，按 readTail 原子返回的大小和偏移计算同一句话位置", async () => {
    const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
    const sessionId = ConversationSessionIdSchema.parse("550e8400-e29b-41d4-a716-446655442006");
    const line = `${JSON.stringify({ type: "user", timestamp: "2026-12-26T00:00:01.000Z", message: { role: "user", content: "同一句话" } })}\n`;
    const reply = `${JSON.stringify({ type: "assistant", timestamp: "2026-12-26T00:00:02.000Z", message: { role: "assistant", content: "收到" } })}\n`;
    const tailBytes = Buffer.from(`${"x".repeat(500)}\n${line}${reply}`, "utf8");
    const atomicSize = 20_585;
    const atomicOffset = atomicSize - tailBytes.length;
    let statCall = 0;

    const probe = new BoardConversationActivityProbe({
      store,
      herdrClient: new FakeHerdrClient([], []),
      logger: createNoopLogger(),
      sessionLocator: {
        locate: () =>
          Promise.resolve({
            kind: "located",
            session: {
              provider: "claude_code",
              sessionId,
              filePath: "/virtual/session.jsonl",
              fullFilePath: null,
              fileExists: true,
            },
          }),
      },
      localFileReader: {
        statFile: () => {
          statCall += 1;
          return Promise.resolve({
            exists: true,
            inode: "1:6",
            sizeBytes: statCall === 1 ? 20_000 : atomicSize,
            mtimeMs: 1_000 + statCall,
          });
        },
        readRange: () =>
          Promise.resolve({
            exists: true,
            inode: "1:6",
            sizeBytes: atomicSize,
            offsetBytes: atomicOffset,
            bytes: tailBytes,
          }),
        readTail: () =>
          Promise.resolve({
            exists: true,
            inode: "1:6",
            sizeBytes: atomicSize,
            offsetBytes: atomicOffset,
            bytes: tailBytes,
          }),
      },
    });
    const target = {
      agentId: AGENT,
      provider: "claude_code" as const,
      terminal: {
        address: "t1",
        name: "liaison",
        parent: null,
        labels: {},
        argv: ["claude"],
        cwd: "/virtual",
        state: "live" as const,
        created_ms: 0,
        title: "Wait",
        turn: 1,
        reported: true,
        pid: process.pid,
        status: { state: "done" as const, app: "claude-code" },
        status_ms: 0,
        foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: "/virtual" },
      },
      machineInfo: { machineCode: LOCAL_MACHINE_CODE, machineLabel: "Local", machineConnected: true, hcMachineName: null },
    };
    try {
      const first = await probe.readLocal(target, () => Date.parse("2026-12-26T00:00:05.000Z"));
      const second = await probe.readLocal(target, () => Date.parse("2026-12-26T00:00:06.000Z"));
      const expectedOffset = atomicOffset + 501;
      expect(first.turnStarter?.byteOffset).toBe(expectedOffset);
      expect(second.turnStarter?.byteOffset).toBe(expectedOffset);
    } finally {
      store.close();
    }
  });
});
