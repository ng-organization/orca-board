import {
  AgentIdSchema,
  LOCAL_MACHINE_CODE,
  RemoteRepoProjectIdSchema,
  TerminalIdSchema,
  type SlashCommand,
} from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { HerdrRpcError } from "../adapters/herdr-rpc-protocol.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import type { AgentSlashCommandsService } from "./agent-slash-commands-service.ts";
import type { AgentRuntimeTarget, BoardService } from "./board-service.ts";
import type { ConversationService } from "./conversation-service.ts";
import { createOwnerSendService, parseSlashCommandCandidate } from "./owner-send-service.ts";
import { StagedImageStore } from "./staged-image-store.ts";

const AGENT_1 = AgentIdSchema.parse("m1:t1");
const PROJECT_ID = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");

const COMMANDS: readonly SlashCommand[] = [
  { name: "compact", description: "compact", argumentHint: "<instructions>", aliases: [], builtin: true },
  { name: "clear", description: "clear", argumentHint: null, aliases: ["reset", "new"], builtin: true },
  { name: "plugin:cmd", description: "plugin", argumentHint: null, aliases: [], builtin: false },
];

function makeRuntime(provider: "claude_code" | "agy" = "claude_code"): AgentRuntimeTarget {
  const terminal: HerdrTerminal = {
    address: "t1",
    name: "worker",
    parent: null,
    labels: {},
    argv: [provider === "claude_code" ? "claude" : "agy"],
    state: "live",
    cwd: "/workspace/demo",
    created_ms: 1_700_000_000_000,
    title: "",
    turn: 1,
    reported: true,
    pid: 100,
    foreground: { name: provider === "claude_code" ? "claude" : "agy", pid: 100, argv: ["ai"], cwd: "/workspace/demo" },
    status: { state: "idle" },
  };
  return {
    summary: {
      id: AGENT_1,
      terminalId: TerminalIdSchema.parse(AGENT_1),
      machineCode: LOCAL_MACHINE_CODE,
      machineLabel: "local",
      projectId: PROJECT_ID,
      name: "worker",
      parentTerminalId: null,
      roleLabel: null,
      groupLabel: null,
      provider,
      status: "idle",
      waitingKind: null,
      statusSince: "2026-12-20T10:00:00.000Z",
      activity: null,
      turnSeq: 1,
    },
    project: { kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "demo" },
    terminal,
    hcAddress: "t1",
    machineInfo: { machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineConnected: true },
  };
}

function makeHarness(options?: {
  readonly listResult?: ReturnType<AgentSlashCommandsService["listSlashCommands"]>;
  readonly typeSlashResult?: Promise<{ readonly status?: string | null; readonly turn?: number | null }>;
  readonly sendResult?: Promise<{ readonly started?: boolean | null; readonly status?: string | null; readonly turn: number }>;
}) {
  const runtime = makeRuntime();
  const sendToTerminal = vi.fn(() => options?.sendResult ?? Promise.resolve({ started: true, status: "working", turn: 2 }));
  const typeSlashCommand = vi.fn(() => options?.typeSlashResult ?? Promise.resolve({ status: "idle", turn: 1 }));
  const untrackOutboundMessage = vi.fn();
  const herdrClient: HerdrClientPort = {
    start: vi.fn(), listMachines: vi.fn(), listTerminals: vi.fn(), readTerminalScreen: vi.fn(),
    putTerminalFile: vi.fn(), interruptTerminal: vi.fn(), execOnMachine: vi.fn(),
    isConnected: () => true, close: vi.fn(),
  };
  const herdrDispatch: HerdrDispatchPort = { sendToTerminal, typeSlashCommand, runTerminal: vi.fn() };
  const boardService: BoardService = {
    start: vi.fn(), stop: vi.fn(), listAgents: vi.fn(), markAgentRead: vi.fn(),
    subscribeEvents: vi.fn(), listMachineStates: vi.fn(), pollMachinesOnce: vi.fn(),
    pruneExpiredCrashesOnce: vi.fn(), getAgentRuntime: (id) => (id === AGENT_1 ? runtime : null),
    getTerminalRuntime: vi.fn(), notifyConversationUpdated: vi.fn(),
    onAgentLifecycleChange: () => () => undefined, readTerminalScreen: vi.fn(), watchTerminalScreen: vi.fn(),
  };
  const conversationService: ConversationService = {
    getConversation: vi.fn(), listSessions: vi.fn(), getOutput: vi.fn(), subscribeConversation: vi.fn(),
    capturePreSendWatermark: vi.fn().mockResolvedValue({
      sessionId: null, byteOffset: 0, liveSessionVanished: false, remoteForegroundDead: false,
    }),
    registerPendingOutboundMessage: vi.fn(), untrackOutboundMessage,
    nudgeAfterSend: vi.fn(), trackOutboundMessage: vi.fn(), close: vi.fn(),
  };
  const agentSlashCommandsService: AgentSlashCommandsService = {
    listSlashCommands: vi.fn(() => options?.listResult ?? Promise.resolve({
      ok: true as const,
      output: { supported: true, commands: [...COMMANDS], fetchedAt: "2026-12-20T10:00:00.000Z" },
    })),
  };
  const logger = createNoopLogger();
  const stagedImages = new StagedImageStore({
    herdrClient, logger, cleanupIntervalMs: 0, unusedTtlMs: 1_000, usedTtlMs: 2_000,
  });
  const ownerSend = createOwnerSendService({
    boardService, conversationService, stagedImages, herdrClient, herdrDispatch,
    agentSlashCommandsService, logger,
    inspectLocalProcess: () => Promise.resolve({ alive: true, comm: "claude", argv: ["claude"] }),
    now: () => new Date("2026-12-20T10:10:00.000Z"),
  });
  return { ownerSend, stagedImages, sendToTerminal, typeSlashCommand, untrackOutboundMessage, agentSlashCommandsService };
}

it("parses slash command candidates accurately without matching paths or plain text", () => {
  expect(parseSlashCommandCandidate("/compact")).toEqual({ command: "compact", trailingSpace: false, rest: "" });
  expect(parseSlashCommandCandidate("/compact 保留要点")).toEqual({ command: "compact", trailingSpace: true, rest: "保留要点" });
  expect(parseSlashCommandCandidate("/compact   保留要点")).toEqual({ command: "compact", trailingSpace: true, rest: "  保留要点" });
  expect(parseSlashCommandCandidate("/compact\n保留要点")).toEqual({ command: "compact", trailingSpace: false, rest: "\n保留要点" });
  expect(parseSlashCommandCandidate("/compact ")).toEqual({ command: "compact", trailingSpace: true, rest: "" });
  expect(parseSlashCommandCandidate("/plugin:cmd arg")).toEqual({ command: "plugin:cmd", trailingSpace: true, rest: "arg" });
  for (const nonCommand of ["/", "/Users/a/b.ts", "/home/a/b.md hi", "/compact/sub", " /compact", "hello", "/紧凑"]) {
    expect(parseSlashCommandCandidate(nonCommand), nonCommand).toBeNull();
  }
});

it("handles aliases, newline arguments, plugin namespaces, and trailing-space-only commands", async () => {
  const h = makeHarness();
  try {
    await h.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "idle", text: "/reset" });
    await h.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "idle", text: "/compact\n保留细节" });
    await h.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "idle", text: "/plugin:cmd 参数" });
    await h.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "idle", text: "/compact " });

    expect(h.typeSlashCommand.mock.calls).toEqual([
      [{ terminal: "t1", command: "reset", trailingSpace: false, submit: true }],
      [{ terminal: "t1", command: "compact", trailingSpace: false, submit: false }],
      [{ terminal: "t1", command: "plugin:cmd", trailingSpace: true, submit: false }],
      [{ terminal: "t1", command: "compact", trailingSpace: true, submit: true }],
    ]);
    expect(h.sendToTerminal.mock.calls).toEqual([
      [{ terminal: "t1", text: "\n保留细节", ifStatus: "idle" }],
      [{ terminal: "t1", text: "参数", ifStatus: "idle" }],
    ]);
  } finally {
    h.stagedImages.close();
  }
});

it("untracks and returns error without pasting when typing command or sending args fails", async () => {
  const hTypeFail = makeHarness({
    typeSlashResult: Promise.reject(new HerdrRpcError(-32000, "unavailable", { kind: "unavailable" })),
  });
  try {
    const res = await hTypeFail.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "idle", text: "/compact 说明" });
    expect(res).toMatchObject({ ok: false, code: "TERMINAL_NOT_READY" });
    expect(hTypeFail.sendToTerminal).not.toHaveBeenCalled();
    expect(hTypeFail.untrackOutboundMessage).toHaveBeenCalledTimes(1);
  } finally {
    hTypeFail.stagedImages.close();
  }

  const hArgsFail = makeHarness({
    sendResult: Promise.reject(new HerdrRpcError(-32000, "status_mismatch", { kind: "status_mismatch" })),
  });
  try {
    const res = await hArgsFail.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "idle", text: "/compact 说明" });
    expect(res).toMatchObject({ ok: false, code: "AGENT_STATUS_NOT_SENDABLE" });
    expect(hArgsFail.typeSlashCommand).toHaveBeenCalledTimes(1);
    expect(hArgsFail.sendToTerminal).toHaveBeenCalledTimes(1);
    expect(hArgsFail.untrackOutboundMessage).toHaveBeenCalledTimes(1);
  } finally {
    hArgsFail.stagedImages.close();
  }
});

it("falls back to sendToTerminal when slash command lookup throws", async () => {
  const h = makeHarness({ listResult: Promise.reject(new Error("boom")) });
  try {
    const res = await h.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "idle", text: "/compact 说明" });
    expect(res.ok).toBe(true);
    expect(h.typeSlashCommand).not.toHaveBeenCalled();
    expect(h.sendToTerminal).toHaveBeenCalledWith({ terminal: "t1", text: "/compact 说明", ifStatus: "idle" });
  } finally {
    h.stagedImages.close();
  }
});
