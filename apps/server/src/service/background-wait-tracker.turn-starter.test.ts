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
  state: "working" | "done",
  records: Readonly<Record<string, HerdrStatus>>,
  statusMs: number,
): Pick<HerdrTerminal, "status" | "records" | "status_ms"> {
  return { status: { state, app: "claude-code" }, records, status_ms: statusMs };
}

/** 一次扫到文件末尾的读取：里面有哪些时刻的人话。`readSeq` 是这次读取的先后号。 */
function heard(readSeq: number, ...humanTimestampsMs: number[]): ClaudeTurnStarterObservation {
  return { starter: "human", inode: "1:1", byteOffset: 0, humanTimestampsMs, scanComplete: true, readSeq };
}

/** 上一次停下在 1000，这一轮在 2000 开工。 */
function startTurn(): BackgroundWaitTracker {
  const tracker = new BackgroundWaitTracker();
  tracker.evaluate(AGENT, term("done", NONE, 1_000), heard(1), 1);
  tracker.evaluate(AGENT, term("working", NONE, 2_000), heard(1), 1);
  return tracker;
}

describe("BackgroundWaitTracker：只看上次停下以后有没有人问过 (#1998)", () => {
  it("首次停下即使看到人发话仍从严算在等（保留 #1378 启动语义）", () => {
    const tracker = new BackgroundWaitTracker();
    expect(tracker.evaluate(AGENT, term("done", WAIT_ONLY, 1_000), heard(1, 900), 1)).toBe(true);
    expect(tracker.hasPendingHumanCheck(AGENT)).toBe(false);
  });

  it("人话已经读到就当场放行，停下以后才读到就在重读时放行", () => {
    expect(startTurn().evaluate(AGENT, term("done", WAIT_ONLY, 3_000), heard(2, 1_500), 2)).toBe(false);

    const delayed = startTurn();
    expect(delayed.evaluate(AGENT, term("done", WAIT_ONLY, 3_000), heard(1), 1)).toBe(true);
    expect(delayed.hasPendingHumanCheck(AGENT)).toBe(true);
    expect(delayed.evaluate(AGENT, term("done", WAIT_ONLY, 3_000), heard(2, 1_500), 2)).toBe(false);
    expect(delayed.hasPendingHumanCheck(AGENT)).toBe(false);
  });

  it.each([500, 3_500])("人话在 %i，不在上次停下到这次停下之间，不算问过这一轮", (at) => {
    const tracker = startTurn();
    expect(tracker.evaluate(AGENT, term("done", WAIT_ONLY, 3_000), heard(2, at), 1)).toBe(true);
    expect(tracker.hasPendingHumanCheck(AGENT)).toBe(false);
  });

  it("停下以前就发出的读取带不回「没人问过」的结论，要等停下以后的读取", () => {
    const tracker = startTurn();
    expect(tracker.evaluate(AGENT, term("done", WAIT_ONLY, 3_000), heard(1), 1)).toBe(true);
    expect(tracker.hasPendingHumanCheck(AGENT)).toBe(true);
    expect(tracker.evaluate(AGENT, term("done", WAIT_ONLY, 3_000), heard(2), 2)).toBe(true);
    expect(tracker.hasPendingHumanCheck(AGENT)).toBe(false);
  });

  it("读不到对话记录时保持从严", () => {
    expect(startTurn().evaluate(AGENT, term("done", WAIT_ONLY, 3_000))).toBe(true);
    expect(startTurn().evaluate(AGENT, term("done", WAIT_ONLY, 3_000), null, 1)).toBe(true);
  });

  it("停下时还没读到任何记录，之后读到了照样放行", () => {
    const tracker = startTurn();
    expect(tracker.evaluate(AGENT, term("done", WAIT_ONLY, 3_000), null, 1)).toBe(true);
    expect(tracker.evaluate(AGENT, term("done", WAIT_ONLY, 3_000), heard(2, 1_500), 2)).toBe(false);
  });

  it("停下以后才问的话不算上一轮的，留给下一轮", () => {
    const tracker = startTurn();
    expect(tracker.evaluate(AGENT, term("done", WAIT_ONLY, 3_000), null, 1)).toBe(true);
    expect(tracker.evaluate(AGENT, term("done", WAIT_ONLY, 3_000), heard(2, 3_500), 2)).toBe(true);
    tracker.evaluate(AGENT, term("working", WAIT_ONLY, 4_000), heard(2, 3_500), 2);
    expect(tracker.evaluate(AGENT, term("done", { wait2: WAIT_REC }, 5_000), heard(3, 3_500), 3)).toBe(false);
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

  it("statFile 与 readTail 之间文件变长时，按 readTail 原子返回的大小和偏移接着扫，两次都认得出这句人话", async () => {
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
      const heardAt = [Date.parse("2026-12-26T00:00:01.000Z")];
      expect(first.turnStarter?.humanTimestampsMs).toEqual(heardAt);
      expect(second.turnStarter?.humanTimestampsMs).toEqual(heardAt);
    } finally {
      store.close();
    }
  });
});
