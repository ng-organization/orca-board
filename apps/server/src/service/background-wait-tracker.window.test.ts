import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentIdSchema, ConversationSessionIdSchema, TerminalIdSchema, deriveLocalProjectId, type MachineCode } from "@orca-board/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClaudeTurnStarterObservation } from "../adapters/claude-turn-starter.ts";
import { HerdrTerminalSchema, type HerdrStatus, type HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { BackgroundWaitTracker } from "./background-wait-tracker.ts";
import {
  WAIT_REC,
  appendJsonLine,
  runTurnStarterCleanups,
  startBoardWithTranscript,
} from "./background-wait-turn-starter-test-fixture.ts";
import { BoardActivityTracker } from "./board-activity-tracker.ts";
import { createBoardRuntimeState } from "./board-agent-publishing.ts";
import { BoardConversationRounds } from "./board-conversation-rounds.ts";
import { FakeHerdrClient, boxMachine, createClock } from "./board-service-agent-writes-test-fixture.ts";
import { createBoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";

const AGENT = AgentIdSchema.parse("m1:t1");
const WAIT_ONLY: Readonly<Record<string, HerdrStatus>> = { wait: WAIT_REC };
const NONE: Readonly<Record<string, HerdrStatus>> = {};

function timedTerm(
  state: "working" | "done" | "idle",
  records: Readonly<Record<string, HerdrStatus>>,
  statusMs: number,
): Pick<HerdrTerminal, "status" | "records" | "status_ms"> {
  return { status: { state, app: "claude-code" }, records, status_ms: statusMs };
}

function windowObs(
  humanTimestampsMs: readonly number[],
  opts?: { readonly scanComplete?: boolean; readonly readSeq?: number },
): ClaudeTurnStarterObservation {
  return {
    starter: "human",
    inode: "1:1",
    byteOffset: 100,
    humanTimestampsMs,
    ...(opts?.scanComplete !== undefined ? { scanComplete: opts.scanComplete } : {}),
    ...(opts?.readSeq !== undefined ? { readSeq: opts.readSeq } : {}),
  };
}

afterEach(runTurnStarterCleanups);

describe("BackgroundWaitTracker 时间窗不变性", () => {
  it("只认落在 (prevStopAtMs, stopAtMs] 内的人话，与读几次、什么时候读无关", () => {
    const tracker = new BackgroundWaitTracker();
    tracker.evaluate(AGENT, timedTerm("idle", NONE, 1_000), null, 1);
    tracker.evaluate(AGENT, timedTerm("working", NONE, 1_100), null, 1);
    // 停在 1_500，此时还没读到记录。
    expect(tracker.evaluate(AGENT, timedTerm("done", WAIT_ONLY, 1_500), null, 2)).toBe(true);
    expect(tracker.hasPendingHumanCheck(AGENT)).toBe(true);

    // 停下之前发起的旧读取（readSeq=2 <= 2）即使窗内没人也不关闭待重判。
    expect(tracker.evaluate(AGENT, timedTerm("done", WAIT_ONLY, 1_500), windowObs([500, 1_600], { scanComplete: true, readSeq: 2 }), 2)).toBe(true);
    expect(tracker.hasPendingHumanCheck(AGENT)).toBe(true);

    // 未扫完 EOF（scanComplete=false）也不关闭待重判。
    expect(tracker.evaluate(AGENT, timedTerm("done", WAIT_ONLY, 1_500), windowObs([500], { scanComplete: false, readSeq: 3 }), 3)).toBe(true);
    expect(tracker.hasPendingHumanCheck(AGENT)).toBe(true);

    // 停下之后的新读取扫到人话（哪怕后面又多了 1_600 的未开工新问）立刻放行。
    expect(tracker.evaluate(AGENT, timedTerm("done", WAIT_ONLY, 1_500), windowObs([500, 1_200, 1_600], { scanComplete: true, readSeq: 4 }), 4)).toBe(false);
    expect(tracker.hasPendingHumanCheck(AGENT)).toBe(false);
  });

  it("停下后新读取扫完且窗内无人话时关闭待重判并保持在等", () => {
    const tracker = new BackgroundWaitTracker();
    tracker.evaluate(AGENT, timedTerm("idle", NONE, 1_000), null, 1);
    tracker.evaluate(AGENT, timedTerm("working", NONE, 1_100), null, 1);
    expect(tracker.evaluate(AGENT, timedTerm("done", WAIT_ONLY, 1_500), null, 2)).toBe(true);
    expect(tracker.evaluate(AGENT, timedTerm("done", WAIT_ONLY, 1_500), windowObs([900, 1_000, 1_501], { scanComplete: true, readSeq: 3 }), 3)).toBe(true);
    expect(tracker.hasPendingHumanCheck(AGENT)).toBe(false);
  });

  it("同一组场景不管读盘在哪些时刻插入，结果一致", () => {
    const run = (readAtWorking: boolean, readBeforeStopFinish: boolean) => {
      const tracker = new BackgroundWaitTracker();
      tracker.evaluate(AGENT, timedTerm("idle", NONE, 1_000), null, 1);
      tracker.evaluate(AGENT, timedTerm("working", NONE, 1_100), readAtWorking ? windowObs([900], { scanComplete: true, readSeq: 2 }) : null, 2);
      const stopStarter = readBeforeStopFinish ? windowObs([900], { scanComplete: true, readSeq: 2 }) : null;
      expect(tracker.evaluate(AGENT, timedTerm("done", WAIT_ONLY, 1_500), stopStarter, 2)).toBe(true);
      return tracker.evaluate(AGENT, timedTerm("done", WAIT_ONLY, 1_500), windowObs([900, 1_250], { scanComplete: true, readSeq: 3 }), 3);
    };
    expect(run(false, false)).toBe(false);
    expect(run(true, false)).toBe(false);
    expect(run(false, true)).toBe(false);
    expect(run(true, true)).toBe(false);
  });

  it("遗产游标回退路径：未答通知不吞人话、无基线保留上一轮停下时刻、无后台轮次清 sawEmptyTranscript", () => {
    // 1. 未答复的非人起头不推进游标吞掉人话
    const mid = new BackgroundWaitTracker();
    mid.evaluate(AGENT, timedTerm("idle", NONE, 1_000), { starter: "human", inode: "1:1", byteOffset: 0 });
    mid.evaluate(AGENT, timedTerm("working", NONE, 1_100), { starter: "human", inode: "1:1", byteOffset: 0 });
    expect(mid.evaluate(AGENT, timedTerm("done", WAIT_ONLY, 1_500), null)).toBe(true);
    expect(mid.evaluate(AGENT, timedTerm("done", WAIT_ONLY, 1_500), {
      starter: "background", inode: "1:1", byteOffset: 200,
      hasAssistantAfter: false, answeredHumanByteOffset: 0,
      answeredNonHumanByteOffset: null, lastNonHumanByteOffset: 200,
    })).toBe(true);
    expect(mid.hasPendingHumanCheck(AGENT)).toBe(true);
    expect(mid.evaluate(AGENT, timedTerm("done", WAIT_ONLY, 1_500), {
      starter: "background", inode: "1:1", byteOffset: 200,
      hasAssistantAfter: true, answeredHumanByteOffset: 100,
      answeredNonHumanByteOffset: 200, lastNonHumanByteOffset: 200,
    })).toBe(false);

    // 2. 无基线异步重判保留上一轮停下时间戳
    const noBase = new BackgroundWaitTracker();
    noBase.evaluate(AGENT, timedTerm("idle", NONE, 10_000), null);
    noBase.evaluate(AGENT, timedTerm("working", NONE, 11_000), null);
    expect(noBase.evaluate(AGENT, timedTerm("done", WAIT_ONLY, 15_000), null)).toBe(true);
    expect(noBase.evaluate(AGENT, timedTerm("done", WAIT_ONLY, 15_000), {
      starter: "human", inode: "1:1", byteOffset: 200,
      answeredHumanByteOffset: 200, answeredHumanTimestampMs: 12_000,
    })).toBe(false);

    // 3. 新会话首轮无后台结束后清掉 sawEmptyTranscript，次轮转发不误放行
    const nextTurn = new BackgroundWaitTracker();
    nextTurn.evaluate(AGENT, timedTerm("idle", NONE, 1_000), null);
    nextTurn.observeNoTranscript(AGENT);
    nextTurn.evaluate(AGENT, timedTerm("working", NONE, 1_100), null);
    nextTurn.evaluate(AGENT, timedTerm("done", NONE, 1_200), null);
    nextTurn.evaluate(AGENT, timedTerm("working", NONE, 1_300), null);
    expect(nextTurn.evaluate(AGENT, timedTerm("done", WAIT_ONLY, 1_500), null)).toBe(true);
    expect(nextTurn.evaluate(AGENT, timedTerm("done", WAIT_ONLY, 1_500), {
      starter: "relayed", inode: "1:1", byteOffset: 200,
      answeredHumanByteOffset: 0, answeredHumanTimestampMs: 1_000,
      answeredNonHumanByteOffset: 200, lastNonHumanByteOffset: 200,
    })).toBe(true);
  });
});

describe("补读、忙时补跑、非 Claude 不多读、远端 noTranscript", () => {
  it("停下并挂新后台记录时马上补读，不等定时轮询", async () => {
    const { herdr, clock, filePath, reads, currentAgent } = await startBoardWithTranscript(() => "located");
    await vi.waitFor(() => { expect(reads.started).toBeGreaterThan(0); });
    clock.ms += 100;
    appendJsonLine(filePath, {
      type: "user", timestamp: new Date(clock.ms).toISOString(),
      message: { role: "user", content: "现在怎么样？" },
    });
    clock.ms += 100;
    await herdr.emit("status", "t1", { status: { state: "working", app: "claude-code" }, reported: true, status_ms: clock.ms });
    clock.ms += 100;
    appendJsonLine(filePath, {
      type: "assistant", timestamp: new Date(clock.ms).toISOString(),
      message: { role: "assistant", content: "很好。" },
    });
    const beforeStop = reads.started;
    clock.ms += 100;
    await herdr.emit("status", "t1", {
      status: { state: "done", app: "claude-code" },
      records: WAIT_ONLY, reported: true, status_ms: clock.ms,
    });
    await vi.waitFor(() => {
      expect(reads.started).toBeGreaterThan(beforeStop);
      expect(currentAgent().status).toBe("new_reply");
    });
  });

  it("local 通道忙时收到 requeueIfBusy=true 会在本轮完成后自动补跑一轮", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-rounds-requeue-")));
    const filePath = join(root, "session.jsonl");
    const clock = createClock();
    appendJsonLine(filePath, { type: "user", timestamp: new Date(clock.ms - 2_000).toISOString(), message: { role: "user", content: "旧问" } });
    appendJsonLine(filePath, { type: "assistant", timestamp: new Date(clock.ms - 1_000).toISOString(), message: { role: "assistant", content: "旧答" } });
    const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
    const sessionId = ConversationSessionIdSchema.parse("550e8400-e29b-41d4-a716-446655442099");
    let releaseFirstRead: () => void = () => undefined;
    let locateCalls = 0;
    const herdr = new FakeHerdrClient([], [{
      address: "t1", name: "claude", parent: null, labels: {}, argv: ["claude"], cwd: root,
      state: "live", created_ms: clock.ms - 10_000, title: "T", turn: 1, reported: true,
      pid: process.pid, status: { state: "done", app: "claude-code" }, status_ms: clock.ms - 500,
      foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: root },
    }]);
    const board = createBoardService({
      herdrClient: herdr,
      projectResolver: {
        resolveProject: ({ machineCode, cwd }) => Promise.resolve({ kind: "local", id: deriveLocalProjectId(machineCode, cwd), machineCode, name: "app" }),
        lookupRemoteRepo: () => Promise.resolve(null),
        clearCache: () => undefined,
      },
      store,
      eventBus: createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 24, now: () => new Date(clock.ms) }),
      logger: createNoopLogger(),
      sessionLocator: {
        locate: async () => {
          locateCalls += 1;
          if (locateCalls === 1) {
            await new Promise<void>((resolve) => { releaseFirstRead = resolve; });
          }
          return {
            kind: "located",
            session: { provider: "claude_code", sessionId, filePath, fullFilePath: null, fileExists: true },
          };
        },
      },
      activityThrottleMs: 0,
      crashedAgentRetentionHours: 24,
      machinePollIntervalMs: 60_000,
      now: () => new Date(clock.ms),
    });
    try {
      await board.start();
      await vi.waitFor(() => { expect(locateCalls).toBe(1); });
      clock.ms += 100;
      appendJsonLine(filePath, { type: "user", timestamp: new Date(clock.ms).toISOString(), message: { role: "user", content: "新问" } });
      await herdr.emit("status", "t1", { status: { state: "working", app: "claude-code" }, reported: true, status_ms: clock.ms });
      clock.ms += 100;
      appendJsonLine(filePath, { type: "assistant", timestamp: new Date(clock.ms).toISOString(), message: { role: "assistant", content: "新答" } });
      clock.ms += 100;
      await herdr.emit("status", "t1", { status: { state: "done", app: "claude-code" }, records: WAIT_ONLY, reported: true, status_ms: clock.ms });
      releaseFirstRead();
      await vi.waitFor(() => {
        expect(locateCalls).toBeGreaterThanOrEqual(2);
        const agent = board.listAgents({ kind: "owner" }).projects.flatMap((p) => p.agents)[0];
        expect(agent?.status).toBe("new_reply");
      });
    } finally {
      releaseFirstRead();
      await board.stop();
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("非 Claude 的 peekTurnStarter 返回 undefined，远端 locateRemote 找不到文件时传 noTranscript", async () => {
    const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
    const events: { agentId: string; hasStarter: boolean; noTranscript: boolean }[] = [];
    const options = {
      herdrClient: new FakeHerdrClient([], []),
      projectResolver: {
        resolveProject: ({ machineCode, cwd }: { readonly machineCode: MachineCode; readonly cwd: string }) =>
          Promise.resolve({ kind: "local" as const, id: deriveLocalProjectId(machineCode, cwd), machineCode, name: "app" }),
        lookupRemoteRepo: () => Promise.resolve(null),
        clearCache: () => undefined,
      },
      store,
      eventBus: createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 24 }),
      logger: createNoopLogger(),
      sessionLocator: { locate: () => Promise.resolve({ kind: "empty" as const }) },
      activityThrottleMs: 0,
      crashedAgentRetentionHours: 24,
      machinePollIntervalMs: 60_000,
    };
    const boardState = createBoardRuntimeState(options, {
      onClearGraceExpire: () => undefined,
      syncAndGetMachineInfo: () => Promise.resolve(null),
      syncOtherProjects: () => undefined,
      pruneExpiredCrashes: () => undefined,
    });
    const rounds = new BoardConversationRounds(
      options,
      new BoardActivityTracker(),
      (agentId, starterObs, noTranscript) => {
        events.push({ agentId, hasStarter: starterObs !== null, noTranscript: noTranscript === true });
      },
    );
    try {
      const agyTarget = {
        agentId: AgentIdSchema.parse("m1:t-agy"),
        provider: "agy" as const,
        terminal: HerdrTerminalSchema.parse({
          address: "t-agy", state: "live", cwd: "/w", created_ms: 0,
          status: { state: "done", app: "agy" },
        }),
        machineInfo: { machineCode: "m1" as const, machineLabel: "local", machineConnected: true, hcMachineName: null },
      };
      rounds.probe(agyTarget);
      expect(rounds.peekTurnStarter(agyTarget.agentId)).toBeUndefined();

      const debugErrors: unknown[] = [];
      const logger = { ...createNoopLogger(), debug: (event: string, fields?: unknown) => { debugErrors.push({ event, fields }); } };
      const box = boxMachine("connected");
      boardState.machines.sync([box], new Date().toISOString(), true);
      const remoteInfo = boardState.machines.resolveForAddress(`${box.name}/t1`);
      if (remoteInfo === null) throw new Error("expected remote machine");
      const remoteClaudeId = AgentIdSchema.parse(`${remoteInfo.machineCode}:t1`);
      const project = { kind: "local" as const, id: deriveLocalProjectId(remoteInfo.machineCode, "/w"), machineCode: remoteInfo.machineCode, name: "w" };
      const remoteTerm = HerdrTerminalSchema.parse({
        address: `${box.name}/t1`, state: "live", cwd: "/w", created_ms: 0,
        pid: 100, foreground: { pid: 100, name: "claude", argv: ["claude"], cwd: "/w" },
        status: { state: "done", app: "claude-code" },
      });
      boardState.projectsById.set(project.id, project);
      boardState.terminalsByAddress.set(`${box.name}/t1`, remoteTerm);
      boardState.addressByAgentId.set(remoteClaudeId, `${box.name}/t1`);
      boardState.publishedByAgentId.set(remoteClaudeId, {
        project,
        summary: {
          id: remoteClaudeId,
          terminalId: TerminalIdSchema.parse(remoteClaudeId),
          machineCode: remoteInfo.machineCode,
          machineLabel: remoteInfo.machineLabel,
          machineReachable: true,
          projectId: project.id,
          name: "worker",
          provider: "claude_code",
          status: "working",
          waitingKind: null,
          statusSince: new Date().toISOString(),
          turnSeq: 1,
          activity: null,
          parentTerminalId: null,
          roleLabel: null,
          groupLabel: null,
        },
      });
      const remoteRounds = new BoardConversationRounds(
        { ...options, logger },
        new BoardActivityTracker(),
        (agentId, starterObs, noTranscript) => {
        events.push({ agentId, hasStarter: starterObs !== null, noTranscript: noTranscript === true });
      },
      );
      remoteRounds.startRound(boardState);
      await vi.waitFor(() => {
        expect(events, JSON.stringify(debugErrors)).toEqual([{ agentId: remoteClaudeId, hasStarter: false, noTranscript: true }]);
      });
      remoteRounds.stop();
    } finally {
      rounds.stop();
      boardState.conversationActivityProbe.stop();
      store.close();
    }
  });
});
