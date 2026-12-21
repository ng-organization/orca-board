import {
  AgentIdSchema, MachineCodeSchema, RemoteRepoProjectIdSchema, TerminalIdSchema, type Identity,
} from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import type { SessionLocateResult, SessionLocatorPort } from "../adapters/conversation-types.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { PerMachineSerialQueue } from "../adapters/remote-file-slice-reader.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import type { AgentRuntimeTarget, BoardService } from "./board-service.ts";
import { createConversationService } from "./conversation-service.ts";

// #949 验收测试 第 1 条（a）：读对话（不指定会话）时远端会话定位报 unreachable，返回 MACHINE_UNREACHABLE。

const REMOTE_AGENT = AgentIdSchema.parse("m2:t1");
const REMOTE_MACHINE = MachineCodeSchema.parse("m2");
const PROJECT_ID = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");
const OWNER: Identity = { kind: "owner" };

function remoteRuntime(): AgentRuntimeTarget {
  const terminal: HerdrTerminal = {
    address: "t1", name: "worker", parent: null, labels: {}, argv: ["claude"], state: "live", cwd: "/workspace/demo",
    created_ms: 1_700_000_000_000, title: "", turn: 1, reported: true, pid: 4242, status: { state: "idle" },
    foreground: { name: "claude", pid: 4243, argv: ["claude"], cwd: "/workspace/demo" },
  };
  return {
    summary: {
      id: REMOTE_AGENT, terminalId: TerminalIdSchema.parse(REMOTE_AGENT), machineCode: REMOTE_MACHINE, machineLabel: "box-b",
      projectId: PROJECT_ID, name: "worker", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code",
      status: "idle", waitingKind: null, statusSince: "2026-12-06T10:00:00.000Z", activity: null, turnSeq: 1,
    },
    project: { kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "demo" },
    terminal, hcAddress: "t1",
    machineInfo: { machineCode: REMOTE_MACHINE, hcMachineName: "box-b", machineLabel: "box-b", machineConnected: true },
  };
}

it("#949-1a 读对话时远端会话定位报 unreachable：返回 MACHINE_UNREACHABLE（带那台机器的编号），不落会话、不去远端读文件", async () => {
  const runtime = remoteRuntime();
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const locate = vi.fn<SessionLocatorPort["locate"]>((): Promise<SessionLocateResult> => Promise.resolve({ kind: "unreachable" }));
  const execOnMachine = vi.fn<HerdrClientPort["execOnMachine"]>();
  const herdrClient: HerdrClientPort = {
    start: vi.fn(), listTerminals: vi.fn(), listMachines: vi.fn(), execOnMachine, isConnected: () => true, close: vi.fn(),
  };
  const boardService: BoardService = {
    start: vi.fn(), stop: vi.fn(), listAgents: vi.fn(), markAgentRead: vi.fn(), subscribeEvents: vi.fn(),
    listMachineStates: vi.fn(), pollMachinesOnce: vi.fn(), pruneExpiredCrashesOnce: vi.fn(),
    getAgentRuntime: (id) => (id === REMOTE_AGENT ? runtime : null), getTerminalRuntime: vi.fn(),
    notifyConversationUpdated: vi.fn(), onAgentLifecycleChange: () => () => undefined,
    readTerminalScreen: vi.fn(), watchTerminalScreen: vi.fn(),
  };
  const service = createConversationService({
    boardService, herdrClient, store, sessionLocator: { locate }, logger: createNoopLogger(),
    remoteQueue: new PerMachineSerialQueue(), remoteExecTimeoutSeconds: 5,
  });
  try {
    expect(await service.getConversation(OWNER, { agentId: REMOTE_AGENT })).toEqual({
      ok: false, code: "MACHINE_UNREACHABLE", machineCode: "m2",
    });
    expect(locate).toHaveBeenCalledTimes(1);
    expect(locate.mock.calls[0]?.[0]).toMatchObject({ machineCode: "m2", hcMachineName: "box-b", machineConnected: true, rootPid: 4242, foregroundPid: 4243 });
    expect(store.listConversationSessions(REMOTE_AGENT)).toEqual([]);
    expect(execOnMachine).not.toHaveBeenCalled();
  } finally {
    service.close();
    store.close();
  }
});
