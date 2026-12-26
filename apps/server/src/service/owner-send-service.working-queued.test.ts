import {
  AgentIdSchema,
  LOCAL_MACHINE_CODE,
  RemoteRepoProjectIdSchema,
  SendAgentMessageInputSchema,
  TerminalIdSchema,
  type SendableAgentStatus,
} from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { computeAgentInstanceKey } from "./agent-instance-key.ts";
import type { AgentRuntimeTarget, BoardService } from "./board-service.ts";
import type { ConversationService } from "./conversation-service.ts";
import { createOwnerSendService } from "./owner-send-service.ts";
import { StagedImageStore } from "./staged-image-store.ts";

const AGENT_1 = AgentIdSchema.parse("m1:t1");
const PROJECT_ID = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");

function makeRuntime(status: SendableAgentStatus, terminalPatch: Partial<HerdrTerminal> = {}): AgentRuntimeTarget {
  const herdrState = status === "working" ? "working" : "idle";
  const terminal: HerdrTerminal = {
    address: "t1",
    name: "worker",
    parent: null,
    labels: {},
    argv: ["claude"],
    state: "live",
    cwd: "/workspace/demo",
    created_ms: 1_700_000_000_000,
    title: "",
    turn: 1,
    reported: true,
    pid: 100,
    foreground: { name: "claude", pid: 100, argv: ["claude"], cwd: "/workspace/demo" },
    status: { state: herdrState },
    ...terminalPatch,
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
      provider: "claude_code",
      status,
      waitingKind: null,
      statusSince: "2026-12-06T10:00:00.000Z",
      activity: null,
      turnSeq: 1,
    },
    project: { kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "demo" },
    terminal,
    hcAddress: "t1",
    machineInfo: {
      machineCode: LOCAL_MACHINE_CODE,
      hcMachineName: null,
      machineLabel: "board-host",
      machineConnected: true,
    },
  };
}

function makeOwnerSendHarness(status: SendableAgentStatus, sendStarted: boolean, terminalPatch?: Partial<HerdrTerminal>) {
  const runtime = makeRuntime(status, terminalPatch);
  const herdrClient: HerdrClientPort = {
    start: vi.fn(), listMachines: vi.fn(), listTerminals: vi.fn(), readTerminalScreen: vi.fn(),
    putTerminalFile: vi.fn(), interruptTerminal: vi.fn(), execOnMachine: vi.fn(),
    isConnected: () => true, close: vi.fn(),
  };
  const sendToTerminal = vi.fn().mockResolvedValue({ started: sendStarted, status: "working", turn: 2 });
  const herdrDispatch: HerdrDispatchPort = {
    sendToTerminal,
    runTerminal: vi.fn(),
  };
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
    registerPendingOutboundMessage: vi.fn(), untrackOutboundMessage: vi.fn(),
    nudgeAfterSend: vi.fn(), trackOutboundMessage: vi.fn(), close: vi.fn(),
  };
  const logger = createNoopLogger();
  const stagedImages = new StagedImageStore({
    herdrClient, logger, cleanupIntervalMs: 0, unusedTtlMs: 1_000, usedTtlMs: 2_000,
  });
  const ownerSend = createOwnerSendService({
    boardService,
    conversationService,
    stagedImages,
    herdrClient,
    herdrDispatch,
    logger,
    inspectLocalProcess: () => Promise.resolve({ alive: true, comm: "claude", argv: ["claude"] }),
    now: () => new Date("2026-12-06T10:10:00.000Z"),
  });
  return { ownerSend, stagedImages, sendToTerminal, boardService };
}

it("[AC-4] returns deliveryState='queued' when working (even with started=true) and 'delivered' when idle or new_reply", async () => {
  const expectedByStatus: readonly (readonly [SendableAgentStatus, "queued" | "delivered"])[] = [
    ["working", "queued"],
    ["idle", "delivered"],
    ["new_reply", "delivered"],
  ];

  for (const [status, expectedDeliveryState] of expectedByStatus) {
    const h = makeOwnerSendHarness(status, true);
    try {
      const res = await h.ownerSend.sendMessage({
        agentId: AGENT_1,
        expectedStatus: status,
        text: `Send while ${status}`,
      });
      expect(res).toMatchObject({
        ok: true,
        output: {
          agentId: AGENT_1,
          deliveryState: expectedDeliveryState,
        },
      });
    } finally {
      h.stagedImages.close();
    }
  }
});

it("终端已停在提示符、只是后台命令还在跑（看板算处理中）时发话：马上就送到，不标排队", async () => {
  const h = makeOwnerSendHarness("working", true, {
    status: { state: "done", app: "claude-code" },
    records: { bg1: { state: "working", app: "claude-code", title: "pnpm test" } },
  });
  try {
    const res = await h.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "working", text: "status?" });
    expect(res).toMatchObject({ ok: true, output: { deliveryState: "delivered" } });
  } finally {
    h.stagedImages.close();
  }
});

/** 名单里这个 AI 的值照后台自己的算法从终端算，算不出就不带。 */
function withInstanceKey(runtime: AgentRuntimeTarget): AgentRuntimeTarget {
  const key: string | undefined = runtime.terminal === null ? undefined : computeAgentInstanceKey(runtime.terminal);
  return key === undefined ? runtime : { ...runtime, summary: { ...runtime.summary, instanceKey: key } };
}

const SEAT = withInstanceKey(makeRuntime("idle"));
const NEXT_IN_SEAT = withInstanceKey(makeRuntime("idle", {
  foreground: { name: "claude", pid: 200, argv: ["claude"], cwd: "/workspace/demo" },
}));
const UNKNOWN_IN_SEAT = makeRuntime("idle", { foreground: null });
const REBUILT_UNKNOWN = withInstanceKey(makeRuntime("idle", { created_ms: 1_700_000_060_000, pid: 200, foreground: null }));

it.each([
  { name: "一直是发话时那个 AI", seen: [SEAT], expectsKey: true, sent: true },
  { name: "收到请求时终端里已经换了人", seen: [NEXT_IN_SEAT], expectsKey: true, sent: false },
  { name: "核对到一半才换了人", seen: [SEAT, NEXT_IN_SEAT], expectsKey: true, sent: false },
  { name: "后台不知道现在是谁，不判换人", seen: [UNKNOWN_IN_SEAT], expectsKey: true, sent: true },
  { name: "终端已经重建过，只是前台程序一时读不到", seen: [REBUILT_UNKNOWN], expectsKey: true, sent: false },
  { name: "旧页面没带这个值，照旧送", seen: [NEXT_IN_SEAT], expectsKey: false, sent: true },
])("送之前核对 expectedInstanceKey：$name", async ({ seen, expectsKey, sent }) => {
  const h = makeOwnerSendHarness("idle", true);
  let reads = 0;
  h.boardService.getAgentRuntime = () => {
    const current = seen[Math.min(reads, seen.length - 1)] ?? null;
    reads += 1;
    return current;
  };
  try {
    const input = SendAgentMessageInputSchema.parse({
      agentId: AGENT_1, expectedStatus: "idle", text: "接着改刚才那一处",
      ...(expectsKey ? { expectedInstanceKey: SEAT.summary.instanceKey } : {}),
    });
    const res = await h.ownerSend.sendMessage(input);
    expect(res.ok).toBe(sent);
    expect(h.sendToTerminal).toHaveBeenCalledTimes(sent ? 1 : 0);
  } finally {
    h.stagedImages.close();
  }
});
