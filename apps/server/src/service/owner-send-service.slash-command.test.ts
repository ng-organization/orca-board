import {
  AgentIdSchema, ImageAttachmentIdSchema, LOCAL_MACHINE_CODE, RemoteRepoProjectIdSchema, TerminalIdSchema,
  type AgentStatus, type SlashCommand,
} from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { HerdrRpcError } from "../adapters/herdr-rpc-protocol.ts";
import type { HerdrClientPort, HerdrStatus, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { AgentSlashCommandsService } from "./agent-slash-commands-service.ts";
import type { AgentRuntimeTarget, BoardService } from "./board-service.ts";
import type { ConversationService } from "./conversation-service.ts";
import { createOwnerSendService, isHerdrStateWaitingForInput, parseSlashCommandCandidate } from "./owner-send-service.ts";
import { StagedImageStore } from "./staged-image-store.ts";

const AGENT_1 = AgentIdSchema.parse("m1:t1");
const PROJECT_ID = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");
const IMAGE_1 = ImageAttachmentIdSchema.parse("img:0123456789abcdef01234567");
const COMMANDS: readonly SlashCommand[] = [
  { name: "compact", description: "compact", argumentHint: "<instructions>", aliases: [], builtin: true },
  { name: "clear", description: "clear", argumentHint: null, aliases: ["reset", "new"], builtin: true },
  { name: "plugin:cmd", description: "plugin", argumentHint: null, aliases: [], builtin: false },
];

function defaultBoardStatusFor(herdrState: HerdrStatus["state"]): Exclude<AgentStatus, "waiting"> {
  if (herdrState === "done") return "new_reply";
  if (herdrState === "working") return "working";
  if (herdrState === "error") return "error";
  return "idle";
}

function makeRuntime(
  herdrState: HerdrStatus["state"] = "idle",
  boardStatus?: Exclude<AgentStatus, "waiting">,
): AgentRuntimeTarget {
  const terminal: HerdrTerminal = {
    address: "t1", name: "worker", parent: null, labels: {}, argv: ["claude"], state: "live",
    cwd: "/workspace/demo", created_ms: 1_700_000_000_000, title: "", turn: 1, reported: true, pid: 100,
    foreground: { name: "claude", pid: 100, argv: ["claude"], cwd: "/workspace/demo" }, status: { state: herdrState },
  };
  const base = {
    id: AGENT_1, terminalId: TerminalIdSchema.parse(AGENT_1), machineCode: LOCAL_MACHINE_CODE, machineLabel: "local",
    projectId: PROJECT_ID, name: "worker", parentTerminalId: null, roleLabel: null, groupLabel: null,
    provider: "claude_code" as const, statusSince: "2026-12-20T10:00:00.000Z", activity: null, turnSeq: 1,
  };
  const summary = herdrState === "blocked"
    ? { ...base, status: "waiting" as const, waitingKind: "approval" as const }
    : { ...base, status: boardStatus ?? defaultBoardStatusFor(herdrState), waitingKind: null };
  return {
    summary, project: { kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "demo" },
    terminal, hcAddress: "t1", machineInfo: { machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineLabel: "board-host", machineConnected: true },
  };
}

function makeHarness(options?: {
  readonly initialRuntime?: AgentRuntimeTarget;
  readonly listResult?: ReturnType<AgentSlashCommandsService["listSlashCommands"]>;
  readonly typeSlashResult?: Promise<{ readonly status?: string | null; readonly turn?: number | null }>;
  readonly clearTypedResult?: Promise<{ readonly status?: string | null; readonly turn?: number | null }>;
  readonly sendResult?: Promise<{ readonly started?: boolean | null; readonly status?: string | null; readonly turn: number }>;
  readonly onList?: () => void;
  readonly onSend?: () => void;
  readonly onInspect?: () => void;
}) {
  let currentRuntime = options?.initialRuntime ?? makeRuntime("idle");
  const warns: { readonly event: string; readonly fields?: Record<string, unknown> }[] = [];
  const logger: ServerLogger = {
    debug: vi.fn(), info: vi.fn(), error: vi.fn(), operation: vi.fn(), usage: vi.fn(),
    warn: (event, fields) => { warns.push({ event, ...(fields !== undefined ? { fields } : {}) }); },
    registerRemoteMachines: vi.fn(), getDroppedCount: () => 0,
  };
  const sendToTerminal = vi.fn(() => {
    options?.onSend?.();
    return options?.sendResult ?? Promise.resolve({ started: true, status: "working", turn: 2 });
  });
  const typeSlashCommand = vi.fn(() => options?.typeSlashResult ?? Promise.resolve({ status: "idle", turn: 1 }));
  const clearTypedSlashCommand = vi.fn(() => options?.clearTypedResult ?? Promise.resolve({ status: "idle", turn: 1 }));
  const untrackOutboundMessage = vi.fn();
  const herdrClient: HerdrClientPort = {
    start: vi.fn(), listMachines: vi.fn(), listTerminals: vi.fn(), readTerminalScreen: vi.fn(),
    putTerminalFile: vi.fn(), interruptTerminal: vi.fn(), execOnMachine: vi.fn(), isConnected: () => true, close: vi.fn(),
  };
  const herdrDispatch: HerdrDispatchPort = { sendToTerminal, typeSlashCommand, clearTypedSlashCommand, runTerminal: vi.fn() };
  const boardService: BoardService = {
    start: vi.fn(), stop: vi.fn(), listAgents: vi.fn(), markAgentRead: vi.fn(), subscribeEvents: vi.fn(),
    listMachineStates: vi.fn(), pollMachinesOnce: vi.fn(), pruneExpiredCrashesOnce: vi.fn(),
    getAgentRuntime: (id) => (id === AGENT_1 ? currentRuntime : null),
    getTerminalRuntime: vi.fn(), notifyConversationUpdated: vi.fn(),
    onAgentLifecycleChange: () => () => undefined, readTerminalScreen: vi.fn(), watchTerminalScreen: vi.fn(),
  };
  const conversationService: ConversationService = {
    getConversation: vi.fn(), listSessions: vi.fn(), getOutput: vi.fn(), subscribeConversation: vi.fn(),
    capturePreSendWatermark: vi.fn().mockResolvedValue({ sessionId: null, byteOffset: 0, liveSessionVanished: false, remoteForegroundDead: false }),
    registerPendingOutboundMessage: vi.fn(), untrackOutboundMessage, nudgeAfterSend: vi.fn(), trackOutboundMessage: vi.fn(), close: vi.fn(),
  };
  const listSlashCommands = vi.fn(() => {
    options?.onList?.();
    return options?.listResult ?? Promise.resolve({
      ok: true as const, output: { supported: true, commands: [...COMMANDS], fetchedAt: "2026-12-20T10:00:00.000Z" },
    });
  });
  const stagedImages = new StagedImageStore({ herdrClient, logger, cleanupIntervalMs: 0, unusedTtlMs: 1_000, usedTtlMs: 2_000 });
  const ownerSend = createOwnerSendService({
    boardService, conversationService, stagedImages, herdrClient, herdrDispatch,
    agentSlashCommandsService: { listSlashCommands }, logger,
    inspectLocalProcess: () => { options?.onInspect?.(); return Promise.resolve({ alive: true, comm: "claude", argv: ["claude"] }); },
    now: () => new Date("2026-12-20T10:10:00.000Z"),
  });
  return {
    ownerSend, stagedImages, sendToTerminal, typeSlashCommand, clearTypedSlashCommand, untrackOutboundMessage, listSlashCommands, warns,
    setRuntime: (next: AgentRuntimeTarget) => { currentRuntime = next; },
  };
}

it("classifies all 5 herdr-core terminal states for waiting-for-input eligibility and parses ASCII slash candidates", () => {
  expect(isHerdrStateWaitingForInput("idle")).toBe(true);
  expect(isHerdrStateWaitingForInput("done")).toBe(true);
  expect(isHerdrStateWaitingForInput("working")).toBe(false);
  expect(isHerdrStateWaitingForInput("blocked")).toBe(false);
  expect(isHerdrStateWaitingForInput("error")).toBe(false);
  expect(isHerdrStateWaitingForInput(null)).toBe(false);
  expect(isHerdrStateWaitingForInput(undefined)).toBe(false);

  expect(parseSlashCommandCandidate("/compact")).toEqual({ command: "compact", trailingSpace: false, rest: "" });
  expect(parseSlashCommandCandidate("/compact ")).toEqual({ command: "compact", trailingSpace: false, rest: "" });
  expect(parseSlashCommandCandidate("/compact\t\n")).toEqual({ command: "compact", trailingSpace: false, rest: "" });
  expect(parseSlashCommandCandidate("/compact 保留要点")).toEqual({ command: "compact", trailingSpace: true, rest: "保留要点" });
  expect(parseSlashCommandCandidate("/compact   保留要点")).toEqual({ command: "compact", trailingSpace: true, rest: "  保留要点" });
  expect(parseSlashCommandCandidate("/compact\n保留要点")).toEqual({ command: "compact", trailingSpace: false, rest: "\n保留要点" });
  expect(parseSlashCommandCandidate("/plugin:cmd arg")).toEqual({ command: "plugin:cmd", trailingSpace: true, rest: "arg" });
  for (const non of ["/", "/Users/a/b.ts", "/home/a/b.md hi", "/compact/sub", " /compact", "hello", "/紧凑", "/compact\u3000保留要点"]) {
    expect(parseSlashCommandCandidate(non), non).toBeNull();
  }
});

it("handles aliases, newline args, plugin namespaces, whitespace-only args, and no-arg deliveryState while idle", async () => {
  const h = makeHarness();
  try {
    const r1 = await h.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "idle", text: "/reset" });
    await h.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "idle", text: "/compact\n保留细节" });
    await h.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "idle", text: "/plugin:cmd 参数" });
    await h.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "idle", text: "/compact   " });
    await h.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "idle", text: "/compact\u3000全角空格" });
    expect(r1).toMatchObject({ ok: true, output: { deliveryState: "delivered" } });
    expect(h.typeSlashCommand.mock.calls).toEqual([
      [{ terminal: "t1", command: "reset", trailingSpace: false, submit: true }],
      [{ terminal: "t1", command: "compact", trailingSpace: false, submit: false }],
      [{ terminal: "t1", command: "plugin:cmd", trailingSpace: true, submit: false }],
      [{ terminal: "t1", command: "compact", trailingSpace: false, submit: true }],
    ]);
    expect(h.sendToTerminal.mock.calls).toEqual([
      [{ terminal: "t1", text: "\n保留细节", ifStatus: "idle", source: "owner" }],
      [{ terminal: "t1", text: "参数", ifStatus: "idle", source: "owner" }],
      [{ terminal: "t1", text: "/compact\u3000全角空格", ifStatus: "idle", source: "owner" }],
    ]);
  } finally { h.stagedImages.close(); }
});

it("types slash commands when herdr state is done (unread new_reply or read idle) without passing ifStatus='idle'", async () => {
  for (const expectedStatus of ["new_reply", "idle"] as const) {
    const h = makeHarness({ initialRuntime: makeRuntime("done", expectedStatus) });
    try {
      const r1 = await h.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus, text: "/compact 保留架构要点" });
      const r2 = await h.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus, text: "/clear" });
      expect(r1).toMatchObject({ ok: true, output: { deliveryState: "delivered" } });
      expect(r2).toMatchObject({ ok: true, output: { deliveryState: "delivered" } });
      expect(h.typeSlashCommand.mock.calls).toEqual([
        [{ terminal: "t1", command: "compact", trailingSpace: true, submit: false }],
        [{ terminal: "t1", command: "clear", trailingSpace: false, submit: true }],
      ]);
      expect(h.sendToTerminal.mock.calls).toEqual([[{ terminal: "t1", text: "保留架构要点", source: "owner" }]]);
    } finally { h.stagedImages.close(); }
  }
});

it("falls back to terminal.send when working and rejects when blocked or error without pressing any keys", async () => {
  const hWorking = makeHarness({ initialRuntime: makeRuntime("working") });
  try {
    expect(await hWorking.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "working", text: "/clear" })).toMatchObject({ ok: true, output: { deliveryState: "queued" } });
    expect(hWorking.typeSlashCommand).not.toHaveBeenCalled();
    expect(hWorking.listSlashCommands).not.toHaveBeenCalled();
    expect(hWorking.sendToTerminal).toHaveBeenCalledWith({ terminal: "t1", text: "/clear", ifStatus: "working", source: "owner" });
  } finally { hWorking.stagedImages.close(); }

  for (const state of ["blocked", "error"] as const) {
    const h = makeHarness({ initialRuntime: makeRuntime(state) });
    try {
      expect(await h.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "idle", text: "/compact 说明" })).toMatchObject({ ok: false, code: "AGENT_STATUS_NOT_SENDABLE" });
      expect(h.typeSlashCommand).not.toHaveBeenCalled();
      expect(h.sendToTerminal).not.toHaveBeenCalled();
    } finally { h.stagedImages.close(); }
  }
});

it("types command then pastes image attachment path when sending slash command with staged image", async () => {
  const h = makeHarness();
  try {
    const spy = vi.spyOn(h.stagedImages, "resolveForSend").mockReturnValue({
      ok: true,
      records: [{
        imageId: IMAGE_1, agentId: AGENT_1, machineCode: LOCAL_MACHINE_CODE, hcMachineName: null,
        remotePath: "/tmp/staged.png", mimeType: "image/png", sizeBytes: 10, uploadedAtMs: 0, expiresAtMs: 1000, usedAtMs: null,
      }],
    });
    expect((await h.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "idle", text: "/compact", imageIds: [IMAGE_1] })).ok).toBe(true);
    expect(h.typeSlashCommand).toHaveBeenCalledWith({ terminal: "t1", command: "compact", trailingSpace: false, submit: false });
    expect(h.sendToTerminal).toHaveBeenCalledWith({ terminal: "t1", text: "\n\n/tmp/staged.png", ifStatus: "idle", source: "owner" });
    spy.mockRestore();
  } finally { h.stagedImages.close(); }
});

it("clears typed prefix with exact backspaces when step 2 fails while still idle or done, and skips when unsafe", async () => {
  for (const [state, expectedStatus] of [["idle", "idle"], ["done", "new_reply"], ["done", "idle"]] as const) {
    const hSafe = makeHarness({
      initialRuntime: makeRuntime(state, expectedStatus),
      sendResult: Promise.reject(new HerdrRpcError(-32000, "unavailable", { kind: "unavailable" })),
    });
    try {
      expect(await hSafe.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus, text: "/compact 说明" })).toMatchObject({ ok: false, code: "TERMINAL_NOT_READY" });
      expect(hSafe.clearTypedSlashCommand).toHaveBeenCalledWith({ terminal: "t1", count: 9 });
      expect(hSafe.warns.find((w) => w.event === "agent_slash_command_args_send_failed")?.fields).toMatchObject({ typedCount: 9, residueCleared: true });
      expect(hSafe.untrackOutboundMessage).toHaveBeenCalledTimes(1);
    } finally { hSafe.stagedImages.close(); }
  }

  for (const nextState of ["working", "blocked"] as const) {
    const hUnsafe = makeHarness({
      initialRuntime: makeRuntime("done", "new_reply"),
      sendResult: Promise.reject(new HerdrRpcError(-32000, "unavailable", { kind: "unavailable" })),
      onSend: () => { hUnsafe.setRuntime(makeRuntime(nextState)); },
    });
    try {
      expect(await hUnsafe.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "new_reply", text: "/compact 说明" })).toMatchObject({ ok: false, code: "TERMINAL_NOT_READY" });
      expect(hUnsafe.clearTypedSlashCommand).not.toHaveBeenCalled();
      expect(hUnsafe.warns.find((w) => w.event === "agent_slash_command_args_send_failed")?.fields).toMatchObject({
        typedCount: 9, residueCleared: false, cleanupReason: "state_not_idle_or_unsafe",
      });
    } finally { hUnsafe.stagedImages.close(); }
  }

  const hFail = makeHarness({
    sendResult: Promise.reject(new HerdrRpcError(-32000, "unavailable", { kind: "unavailable" })),
    clearTypedResult: Promise.reject(new Error("keys_failed")),
  });
  try {
    expect(await hFail.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "idle", text: "/compact 说明" })).toMatchObject({ ok: false, code: "TERMINAL_NOT_READY" });
    expect(hFail.clearTypedSlashCommand).toHaveBeenCalledWith({ terminal: "t1", count: 9 });
    expect(hFail.warns.find((w) => w.event === "agent_slash_command_args_send_failed")?.fields).toMatchObject({
      typedCount: 9, residueCleared: false, cleanupReason: "backspace_failed",
    });
  } finally { hFail.stagedImages.close(); }
});

it("untracks without pasting when typing command fails, and falls back to paste without ifStatus='idle' when lookup fails in done", async () => {
  const hTypeFail = makeHarness({ typeSlashResult: Promise.reject(new HerdrRpcError(-32000, "unavailable", { kind: "unavailable" })) });
  try {
    expect(await hTypeFail.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "idle", text: "/compact 说明" })).toMatchObject({ ok: false, code: "TERMINAL_NOT_READY" });
    expect(hTypeFail.sendToTerminal).not.toHaveBeenCalled();
    expect(hTypeFail.clearTypedSlashCommand).not.toHaveBeenCalled();
    expect(hTypeFail.untrackOutboundMessage).toHaveBeenCalledTimes(1);
  } finally { hTypeFail.stagedImages.close(); }

  const hLookupFail = makeHarness({ initialRuntime: makeRuntime("done", "new_reply"), listResult: Promise.reject(new Error("boom")) });
  try {
    expect((await hLookupFail.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "new_reply", text: "/compact 说明" })).ok).toBe(true);
    expect(hLookupFail.typeSlashCommand).not.toHaveBeenCalled();
    expect(hLookupFail.sendToTerminal).toHaveBeenCalledWith({ terminal: "t1", text: "/compact 说明", source: "owner" });
    expect(hLookupFail.warns.find((w) => w.event === "agent_slash_command_lookup_failed")?.fields).toMatchObject({ code: "SLASH_COMMANDS_UNAVAILABLE", reason: "boom" });
  } finally { hLookupFail.stagedImages.close(); }
});

it("re-checks runtime after probe and verifyLiveAgentProcessBeforeSend so transitions from done or idle never press keys", async () => {
  const hProbeWorking = makeHarness({
    initialRuntime: makeRuntime("done", "new_reply"),
    onList: () => { hProbeWorking.setRuntime(makeRuntime("working")); },
  });
  try {
    expect(await hProbeWorking.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "new_reply", text: "/compact 说明" })).toMatchObject({ ok: false, code: "AGENT_STATUS_NOT_SENDABLE" });
    expect(hProbeWorking.typeSlashCommand).not.toHaveBeenCalled();
    expect(hProbeWorking.sendToTerminal).not.toHaveBeenCalled();
  } finally { hProbeWorking.stagedImages.close(); }

  const hWorking = makeHarness({
    onInspect: () => {
      const base = makeRuntime("idle");
      if (base.terminal !== null) hWorking.setRuntime({ ...base, terminal: { ...base.terminal, status: { state: "working" } } });
    },
  });
  try {
    expect(await hWorking.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "idle", text: "/clear" })).toMatchObject({ ok: true, output: { deliveryState: "queued" } });
    expect(hWorking.typeSlashCommand).not.toHaveBeenCalled();
    expect(hWorking.sendToTerminal).toHaveBeenCalledWith({ terminal: "t1", text: "/clear", ifStatus: "working", source: "owner" });
  } finally { hWorking.stagedImages.close(); }

  const hMoved = makeHarness({
    initialRuntime: makeRuntime("done", "new_reply"),
    onInspect: () => { hMoved.setRuntime({ ...makeRuntime("done", "new_reply"), hcAddress: "t2" }); },
  });
  try {
    expect(await hMoved.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "new_reply", text: "/clear" })).toMatchObject({ ok: false, code: "TERMINAL_NOT_READY" });
    expect(hMoved.typeSlashCommand).not.toHaveBeenCalled();
    expect(hMoved.sendToTerminal).not.toHaveBeenCalled();
  } finally { hMoved.stagedImages.close(); }
});

it("never calls clearTypedSlashCommand on blocked or status_mismatch RPC error even when snapshot is still done", async () => {
  for (const kind of ["blocked", "status_mismatch"] as const) {
    const h = makeHarness({
      initialRuntime: makeRuntime("done", "new_reply"),
      sendResult: Promise.reject(new HerdrRpcError(-32000, kind, { kind })),
    });
    try {
      expect(await h.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "new_reply", text: "/compact 说明" })).toMatchObject({ ok: false, code: "AGENT_STATUS_NOT_SENDABLE" });
      expect(h.clearTypedSlashCommand).not.toHaveBeenCalled();
      expect(h.warns.find((w) => w.event === "agent_slash_command_args_send_failed")?.fields).toMatchObject({
        typedCount: 9, residueCleared: false, cleanupReason: "state_not_idle_or_unsafe",
      });
    } finally { h.stagedImages.close(); }
  }
});
