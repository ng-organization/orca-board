import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentIdSchema,
  ConversationSessionIdSchema,
  LOCAL_MACHINE_CODE,
  MachineCodeSchema,
  OutboundMessageIdSchema,
  RemoteRepoProjectIdSchema,
  TerminalIdSchema,
  type AgentId,
  type ConversationEvent,
  type MachineCode,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import type { LocatedSession, SessionLocateResult } from "../adapters/conversation-types.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { PerMachineSerialQueue, RemoteMachineExecError } from "../adapters/remote-file-slice-reader.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAgentActionService } from "./agent-action-service.ts";
import type { AgentLifecycleEvent, AgentLifecycleListener, AgentRuntimeTarget, BoardService } from "./board-service.ts";
import { createConversationService } from "./conversation-service.ts";
import { createOwnerSendService } from "./owner-send-service.ts";
import { StagedImageStore } from "./staged-image-store.ts";

const createdDirs: string[] = [];
const AGENT_1 = AgentIdSchema.parse("m1:t1");
const PROJECT_ID = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

function makeRuntime(params?: {
  readonly agentId?: AgentId;
  readonly machineCode?: MachineCode;
  readonly status?: "idle" | "working" | "new_reply";
  readonly herdrState?: "idle" | "working" | "done";
  readonly fgPid?: number;
}): AgentRuntimeTarget {
  const agentId = params?.agentId ?? AGENT_1;
  const machineCode = params?.machineCode ?? LOCAL_MACHINE_CODE;
  const isLocal = machineCode === LOCAL_MACHINE_CODE;
  const terminal: HerdrTerminal = {
    address: "t1", name: "worker", parent: null, labels: {}, argv: ["bash"],
    state: "live", cwd: "/workspace/demo", created_ms: 1700000000000,
    title: "", turn: 1, reported: true, pid: 100,
    foreground: { name: "claude", pid: params?.fgPid ?? 999_999, argv: ["claude"], cwd: "/workspace/demo" },
    status: { state: params?.herdrState ?? "done" },
  };
  return {
    summary: {
      id: agentId, terminalId: TerminalIdSchema.parse(agentId), machineCode,
      machineLabel: isLocal ? "local" : "box-b", projectId: PROJECT_ID, name: "worker",
      parentTerminalId: null, roleLabel: null, groupLabel: null,
      provider: "claude_code", status: params?.status ?? "new_reply", waitingKind: null,
      statusSince: "2026-12-06T10:00:00.000Z", activity: null, turnSeq: 1,
    },
    project: { kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "demo" },
    terminal, hcAddress: "t1",
    machineInfo: { machineCode, hcMachineName: isLocal ? null : "box-b", machineLabel: isLocal ? "board-host" : "box-b", machineConnected: true },
  };
}

function makeHarness(params: {
  readonly runtime: AgentRuntimeTarget;
  readonly locateResult: () => SessionLocateResult;
  readonly localFileReader?: Parameters<typeof createConversationService>[0]["localFileReader"];
}) {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const listeners = new Set<AgentLifecycleListener>();
  const sendMock = vi.fn().mockResolvedValue({ started: true, status: "working", turn: 2 });
  const herdrClient: HerdrClientPort = {
    start: vi.fn(), listMachines: vi.fn(), listTerminals: vi.fn(), readTerminalScreen: vi.fn(),
    putTerminalFile: vi.fn(({ name }: { readonly name: string }) => Promise.resolve({ path: `/tmp/staged/${name}`, bytes: 4 })),
    interruptTerminal: vi.fn(), execOnMachine: vi.fn(), isConnected: () => true, close: vi.fn(),
  };
  const herdrDispatch: HerdrDispatchPort = { sendToTerminal: sendMock, runTerminal: vi.fn() };
  const boardService: BoardService = {
    start: vi.fn(), stop: vi.fn(), listAgents: vi.fn(), markAgentRead: vi.fn(),
    subscribeEvents: vi.fn(), listMachineStates: vi.fn(), pollMachinesOnce: vi.fn(),
    pruneExpiredCrashesOnce: vi.fn(), getAgentRuntime: (id) => (id === params.runtime.summary.id ? params.runtime : null),
    getTerminalRuntime: vi.fn(), notifyConversationUpdated: vi.fn(),
    onAgentLifecycleChange: (fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    readTerminalScreen: vi.fn(), watchTerminalScreen: vi.fn(),
  };
  const conversationService = createConversationService({
    boardService, herdrClient, store,
    sessionLocator: { locate: () => Promise.resolve(params.locateResult()) },
    logger: createNoopLogger(), remoteQueue: new PerMachineSerialQueue(), remoteExecTimeoutSeconds: 5,
    ...(params.localFileReader !== undefined ? { localFileReader: params.localFileReader } : {}),
    homeDir: "/home/dev", now: () => new Date("2026-12-06T10:10:00.000Z"),
  });
  const logger = createNoopLogger();
  const stagedImages = new StagedImageStore({ herdrClient, logger, cleanupIntervalMs: 0 });
  const actionService = createAgentActionService({ boardService, herdrClient, logger, stagedImages });
  const ownerSendService = createOwnerSendService({ boardService, conversationService, stagedImages, herdrClient, herdrDispatch, logger });
  return {
    store, sendMock, conversationService, actionService, ownerSendService,
    emitLifecycle: (ev: AgentLifecycleEvent) => { for (const fn of listeners) fn(ev); },
  };
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

it("Review #1: blocks sendMessage in done state when foreground PID exited (ESRCH) or persisted session vanished", async () => {
  // Dead PID 999999 (ESRCH) while cached terminal still reports state=done and foreground=claude
  const h1 = makeHarness({ runtime: makeRuntime({ status: "new_reply", herdrState: "done", fgPid: 999_999 }), locateResult: () => ({ kind: "empty" }) });
  const r1 = await h1.ownerSendService.sendMessage({ agentId: AGENT_1, expectedStatus: "new_reply", text: "rm -rf /nope" });
  expect(r1).toMatchObject({ ok: false, code: "AGENT_STATUS_NOT_SENDABLE" });
  expect(h1.sendMock).not.toHaveBeenCalled();
  h1.actionService.close(); h1.conversationService.close(); h1.store.close();

  // Remote agent with previously recorded session that vanished from live process tree
  const remoteAgent = AgentIdSchema.parse("m2:t1");
  const h2 = makeHarness({
    runtime: makeRuntime({ agentId: remoteAgent, machineCode: MachineCodeSchema.parse("m2"), status: "new_reply", herdrState: "done", fgPid: 500 }),
    locateResult: () => ({ kind: "empty" }),
  });
  h2.store.upsertConversationSession({
    agentId: remoteAgent, sessionId: ConversationSessionIdSchema.parse("old-live-sess"),
    provider: "claude_code", filePath: "/remote/s.jsonl", nowIso: "2026-12-06T10:00:00.000Z", markCurrent: true,
  });
  const r2 = await h2.ownerSendService.sendMessage({ agentId: remoteAgent, expectedStatus: "new_reply", text: "echo oops" });
  expect(r2).toMatchObject({ ok: false, code: "AGENT_STATUS_NOT_SENDABLE" });
  expect(h2.sendMock).not.toHaveBeenCalled();
  h2.actionService.close(); h2.conversationService.close(); h2.store.close();
});

it("Review #2: subscribing to existing conversation does NOT replay old history and still streams new blocks", async () => {
  const dir = makeTempDir("orca-tail-hist-");
  const file = join(dir, "s1.jsonl");
  const oldLine = JSON.stringify({ type: "user", message: { content: "HISTORICAL_DO_NOT_REPLAY" } });
  const oldTool = JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "tu_warm", name: "Read", input: { file_path: "a.ts" } }] },
  });
  const newLine = JSON.stringify({ type: "user", message: { content: "FRESH_AFTER_SUBSCRIBE" } });
  const toolResLine = JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "tu_warm", content: "file-body", is_error: false }] },
  });
  writeFileSync(file, `${oldLine}\n${oldTool}\n`, "utf8");

  const baseReader = (await import("../adapters/local-file-slice-reader.ts")).createLocalFileSliceReader();
  let resolveInitRead: () => void = () => undefined;
  const initReadDone = new Promise<void>((resolve) => { resolveInitRead = resolve; });
  const h = makeHarness({
    runtime: makeRuntime({ status: "idle", herdrState: "idle", fgPid: process.pid }),
    locateResult: () => ({
      kind: "located",
      session: { provider: "claude_code", sessionId: ConversationSessionIdSchema.parse("s1"), filePath: file, fullFilePath: null, fileExists: true },
    }),
    localFileReader: {
      statFile: (p) => baseReader.statFile(p),
      readRange: (p, o, m) => baseReader.readRange(p, o, m),
      readTail: async (p, m) => {
        const res = await baseReader.readTail(p, m);
        resolveInitRead();
        return res;
      },
    },
  });
  const ac = new AbortController();
  const sub = h.conversationService.subscribeConversation(AGENT_1, undefined, ac.signal);
  if (!sub.ok) throw new Error("subscribe failed");
  const iter = sub.stream[Symbol.asyncIterator]();

  await initReadDone;
  appendFileSync(file, `${newLine}\n${toolResLine}\n`, "utf8");
  h.emitLifecycle({ kind: "updated", agentId: AGENT_1, status: "working", turnSeq: 2 });

  const ev1 = await iter.next();
  const ev2 = await iter.next();
  expect(ev1.done).toBe(false);
  expect(ev1.value).toMatchObject({ kind: "conversation_blocks_appended", blocks: [{ kind: "owner_message", text: "FRESH_AFTER_SUBSCRIBE" }] });
  expect(ev2.done).toBe(false);
  expect(ev2.value).toMatchObject({ kind: "conversation_block_updated", block: { kind: "tool_call", toolCallId: "tu_warm", status: "succeeded" } });
  ac.abort(); await iter.return();
  h.actionService.close(); h.conversationService.close(); h.store.close();
});

it("Review #4: DeliveryMatcher does not false-positive read on plain text for image msg, resumed old session, or stat failure", async () => {
  const dir = makeTempDir("orca-deliv-");
  const f1 = join(dir, "s1.jsonl");
  const fOld = join(dir, "s-old.jsonl");
  const histLine = `${JSON.stringify({ type: "user", message: { content: "continue" } })}\n`;
  writeFileSync(f1, histLine, "utf8");
  writeFileSync(fOld, histLine, "utf8");

  let active: LocatedSession = { provider: "claude_code", sessionId: ConversationSessionIdSchema.parse("s1"), filePath: f1, fullFilePath: null, fileExists: true };
  let failStat = false;
  const baseReader = (await import("../adapters/local-file-slice-reader.ts")).createLocalFileSliceReader();
  const h = makeHarness({
    runtime: makeRuntime({ status: "idle", herdrState: "idle", fgPid: process.pid }),
    locateResult: () => ({ kind: "located", session: active }),
    localFileReader: {
      statFile: (p) => (failStat ? Promise.reject(new RemoteMachineExecError(LOCAL_MACHINE_CODE, "timeout")) : baseReader.statFile(p)),
      readRange: (p, o, m) => baseReader.readRange(p, o, m),
      readTail: (p, m) => baseReader.readTail(p, m),
    },
  });

  const sOldId = ConversationSessionIdSchema.parse("s-old");
  h.store.upsertConversationSession({
    agentId: AGENT_1, sessionId: sOldId, provider: "claude_code",
    filePath: fOld, nowIso: "2026-12-06T09:00:00.000Z", markCurrent: false,
  });

  failStat = true;
  const wmFail = await h.conversationService.capturePreSendWatermark(AGENT_1);
  failStat = false;
  const msgA = OutboundMessageIdSchema.parse("msg:statfail01");
  h.conversationService.trackOutboundMessage({ agentId: AGENT_1, messageId: msgA, text: "continue", stagedImagePaths: [], preSendSessionId: wmFail.sessionId, preSendByteOffset: wmFail.byteOffset });

  const wmB = await h.conversationService.capturePreSendWatermark(AGENT_1);
  const msgB = OutboundMessageIdSchema.parse("msg:withimg001");
  h.conversationService.trackOutboundMessage({ agentId: AGENT_1, messageId: msgB, text: "check", stagedImagePaths: ["/tmp/staged/pic.png"], preSendSessionId: wmB.sessionId, preSendByteOffset: wmB.byteOffset });

  const ac = new AbortController();
  const sub = h.conversationService.subscribeConversation(AGENT_1, undefined, ac.signal);
  if (!sub.ok) throw new Error("subscribe failed");
  const iter = sub.stream[Symbol.asyncIterator]();

  appendFileSync(f1, `${JSON.stringify({ type: "user", message: { content: "check" } })}\n`, "utf8");
  h.emitLifecycle({ kind: "updated", agentId: AGENT_1, status: "working", turnSeq: 2 });
  const ev1 = await iter.next();
  expect(ev1.done === false && ev1.value.kind).toBe("conversation_blocks_appended");

  active = { provider: "claude_code", sessionId: ConversationSessionIdSchema.parse("s-old"), filePath: fOld, fullFilePath: null, fileExists: true };
  h.emitLifecycle({ kind: "updated", agentId: AGENT_1, status: "idle", turnSeq: 3 });
  const ev2 = await iter.next();
  expect(ev2.done === false && ev2.value.kind).toBe("conversation_session_switched");

  appendFileSync(fOld, `${JSON.stringify({ type: "user", message: { content: "check\n\n/tmp/staged/pic.png" } })}\n`, "utf8");
  h.emitLifecycle({ kind: "updated", agentId: AGENT_1, status: "working", turnSeq: 4 });
  const collected: ConversationEvent[] = [];
  for (let i = 0; i < 2; i += 1) {
    const n = await iter.next();
    if (n.done !== true) collected.push(n.value);
  }
  expect(collected.some((e) => e.kind === "conversation_delivery_updated" && e.messageId === msgA)).toBe(false);
  expect(collected.some((e) => e.kind === "conversation_delivery_updated" && e.messageId === msgB && e.deliveryState === "read")).toBe(true);

  ac.abort(); await iter.return();
  h.actionService.close(); h.conversationService.close(); h.store.close();
});
