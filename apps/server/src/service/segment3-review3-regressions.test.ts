import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentIdSchema,
  ConversationSessionIdSchema,
  LOCAL_MACHINE_CODE,
  MachineCodeSchema,
  RemoteRepoProjectIdSchema,
  TerminalIdSchema,
  type AgentId,
  type AgentProvider,
  type ConversationEvent,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionLocateResult } from "../adapters/conversation-types.ts";
import { HerdrRpcError } from "../adapters/herdr-connection.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { PerMachineSerialQueue } from "../adapters/remote-file-slice-reader.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import type { AgentLifecycleEvent, AgentLifecycleListener, AgentRuntimeTarget, BoardService } from "./board-service.ts";
import { createConversationService } from "./conversation-service.ts";
import { createOwnerSendService } from "./owner-send-service.ts";
import { StagedImageStore } from "./staged-image-store.ts";

const createdDirs: string[] = [];
const AGENT_1 = AgentIdSchema.parse("m1:t1");
const REMOTE_AGENT = AgentIdSchema.parse("m2:t1");
const PROJECT_ID = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

function makeRuntime(params?: {
  readonly agentId?: AgentId;
  readonly provider?: AgentProvider;
  readonly status?: "idle" | "new_reply" | "working";
  readonly herdrState?: "idle" | "done" | "working";
  readonly fgPid?: number;
}): AgentRuntimeTarget {
  const agentId = params?.agentId ?? AGENT_1;
  const machineCode = agentId.startsWith("m2:") ? MachineCodeSchema.parse("m2") : LOCAL_MACHINE_CODE;
  const isLocal = machineCode === LOCAL_MACHINE_CODE;
  const terminal: HerdrTerminal = {
    address: "t1", name: "worker", parent: null, labels: {}, argv: ["agy"], state: "live",
    cwd: "/workspace/demo", created_ms: 1700000000000, title: "", turn: 1, reported: true,
    pid: params?.fgPid ?? process.pid,
    foreground: { name: "agy", pid: params?.fgPid ?? process.pid, argv: ["agy"], cwd: "/workspace/demo" },
    status: { state: params?.herdrState ?? "done" },
  };
  return {
    summary: {
      id: agentId, terminalId: TerminalIdSchema.parse(agentId), machineCode,
      machineLabel: isLocal ? "local" : "box-b", projectId: PROJECT_ID, name: "worker",
      parentTerminalId: null, roleLabel: null, groupLabel: null,
      provider: params?.provider ?? "agy", status: params?.status ?? "new_reply", waitingKind: null,
      statusSince: "2026-12-06T10:00:00.000Z", activity: null, turnSeq: 1,
    },
    project: { kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "demo" },
    terminal, hcAddress: "t1",
    machineInfo: { machineCode, hcMachineName: isLocal ? null : "box-b", machineLabel: isLocal ? "board-host" : "box-b", machineConnected: true },
  };
}

function makeFullHarness(params: {
  readonly runtime: AgentRuntimeTarget;
  readonly locate: () => Promise<SessionLocateResult>;
  readonly sendToTerminal?: HerdrDispatchPort["sendToTerminal"];
  readonly execOnMachine?: HerdrClientPort["execOnMachine"];
}) {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const listeners = new Set<AgentLifecycleListener>();
  const sendMock = vi.fn(
    params.sendToTerminal ?? (() => Promise.resolve({ started: true, status: "working", turn: 2 })),
  );
  const execMock = vi.fn(
    params.execOnMachine ?? (() => Promise.resolve(fakeHcExecResult({ code: 127, stderr: "no python3", ms: 5 }))),
  );
  const herdrClient: HerdrClientPort = {
    start: vi.fn(), listMachines: vi.fn(), listTerminals: vi.fn(), readTerminalScreen: vi.fn(),
    putTerminalFile: vi.fn(), interruptTerminal: vi.fn(),
    execOnMachine: execMock, isConnected: () => true, close: vi.fn(),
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
  const remoteQueue = new PerMachineSerialQueue();
  const conversationService = createConversationService({
    boardService, herdrClient, store, sessionLocator: { locate: params.locate },
    logger: createNoopLogger(), remoteQueue, remoteExecTimeoutSeconds: 5,
    homeDir: "/home/dev", now: () => new Date("2026-12-06T10:10:00.000Z"),
  });
  const logger = createNoopLogger();
  const stagedImages = new StagedImageStore({ herdrClient, logger, cleanupIntervalMs: 0 });
  const ownerSendService = createOwnerSendService({ boardService, conversationService, stagedImages, herdrClient, herdrDispatch, logger });
  return {
    store, sendMock, execMock, conversationService, ownerSendService, stagedImages,
    emitLifecycle: (ev: AgentLifecycleEvent) => { for (const fn of listeners) fn(ev); },
  };
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

it("Review3 #1: /clear BEFORE sendMessage (capturePreSendWatermark persists new session first) still streams opening blocks and read", async () => {
  const dir = makeTempDir("orca-r3-clear-");
  const f1 = join(dir, "cl-s1.jsonl");
  const f3 = join(dir, "cl-s3.jsonl");
  writeFileSync(f1, `${JSON.stringify({ type: "user", message: { content: "old msg" } })}\n`, "utf8");

  let active: SessionLocateResult = {
    kind: "located",
    session: { provider: "claude_code", sessionId: ConversationSessionIdSchema.parse("cl-s1"), filePath: f1, fullFilePath: null, fileExists: true },
  };
  let firstLocateDone: () => void = () => undefined;
  const firstPollDone = new Promise<void>((resolve) => { firstLocateDone = resolve; });

  const h = makeFullHarness({
    runtime: makeRuntime({ provider: "claude_code", status: "idle", herdrState: "idle" }),
    locate: () => { firstLocateDone(); return Promise.resolve(active); },
    sendToTerminal: () => {
      // AI writes opening turn to cl-s3 right when sendToTerminal runs
      appendFileSync(
        f3,
        `${JSON.stringify({ type: "user", message: { content: "first after clear" } })}\n${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "reply after clear" }] } })}\n`,
        "utf8",
      );
      active = {
        kind: "located",
        session: { provider: "claude_code", sessionId: ConversationSessionIdSchema.parse("cl-s3"), filePath: f3, fullFilePath: null, fileExists: true },
      };
      return Promise.resolve({ started: true, status: "working", turn: 2 });
    },
  });

  const ac = new AbortController();
  const sub = h.conversationService.subscribeConversation(AGENT_1, undefined, ac.signal);
  if (!sub.ok) throw new Error("subscribe failed");
  const iter = sub.stream[Symbol.asyncIterator]();
  await firstPollDone;

  // AI runs /clear -> switches to cl-s3 (empty file) BEFORE user clicks Send
  active = {
    kind: "located",
    session: { provider: "claude_code", sessionId: ConversationSessionIdSchema.parse("cl-s3"), filePath: f3, fullFilePath: null, fileExists: false },
  };

  // User sends first message on cl-s3 -> capturePreSendWatermark persists cl-s3 into SQLite BEFORE tail relocates!
  const sent = await h.ownerSendService.sendMessage({ agentId: AGENT_1, expectedStatus: "idle", text: "first after clear" });
  if (!sent.ok) throw new Error("send failed");

  const events: ConversationEvent[] = [];
  for (let i = 0; i < 3; i += 1) {
    const n = await iter.next();
    if (n.done !== true) events.push(n.value);
  }
  expect(events.map((e) => e.kind)).toEqual([
    "conversation_session_switched",
    "conversation_blocks_appended",
    "conversation_delivery_updated",
  ]);
  expect(events[1]).toMatchObject({
    blocks: [
      { kind: "owner_message", text: "first after clear" },
      { kind: "assistant_reply", text: "reply after clear" },
    ],
  });
  expect(events[2]).toMatchObject({ messageId: sent.output.messageId, deliveryState: "read" });

  ac.abort(); await iter.return();
  h.stagedImages.close(); h.conversationService.close(); h.store.close();
});

it("Review3 #2: tail consuming USER_INPUT BEFORE sendToTerminal resolves still emits read, and failed send rolls back tracking", async () => {
  const dir = makeTempDir("orca-r3-race-");
  const file = join(dir, "transcript.jsonl");
  let active: SessionLocateResult = { kind: "empty" };
  let firstEmptyDone: () => void = () => undefined;
  const firstEmptyPromise = new Promise<void>((resolve) => { firstEmptyDone = resolve; });
  let resolveSendGate: () => void = () => undefined;
  const sendGate = new Promise<void>((resolve) => { resolveSendGate = resolve; });

  const h = makeFullHarness({
    runtime: makeRuntime({ provider: "agy", status: "idle", herdrState: "idle" }),
    locate: () => {
      if (active.kind === "empty") firstEmptyDone();
      return Promise.resolve(active);
    },
    sendToTerminal: async () => {
      // Simulate real herdr-core: PTY writes USER_INPUT & pushes status=working BEFORE terminal.send RPC returns!
      appendFileSync(file, `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>fast echo</USER_REQUEST>" })}\n`, "utf8");
      active = {
        kind: "located",
        session: { provider: "agy", sessionId: ConversationSessionIdSchema.parse("agy-race-1"), filePath: file, fullFilePath: null, fileExists: true },
      };
      h.emitLifecycle({ kind: "updated", agentId: AGENT_1, status: "working", turnSeq: 2 });
      await sendGate;
      return { started: true, status: "working", turn: 2 };
    },
  });

  const ac = new AbortController();
  const sub = h.conversationService.subscribeConversation(AGENT_1, undefined, ac.signal);
  if (!sub.ok) throw new Error("subscribe failed");
  const iter = sub.stream[Symbol.asyncIterator]();
  await firstEmptyPromise;

  const sendPromise = h.ownerSendService.sendMessage({ agentId: AGENT_1, expectedStatus: "idle", text: "fast echo" });
  const ev1 = await iter.next();
  const ev2 = await iter.next();
  resolveSendGate();
  const sent = await sendPromise;
  if (!sent.ok) throw new Error("send failed");

  expect(ev1.done === false && ev1.value).toMatchObject({ kind: "conversation_blocks_appended" });
  expect(ev2.done === false && ev2.value).toMatchObject({
    kind: "conversation_delivery_updated",
    messageId: sent.output.messageId,
    deliveryState: "read",
  });

  ac.abort(); await iter.return();
  h.stagedImages.close(); h.conversationService.close(); h.store.close();

  // Verify failed sendToTerminal rolls back pre-registered pending delivery
  const hErr = makeFullHarness({
    runtime: makeRuntime({ provider: "agy", status: "idle", herdrState: "idle" }),
    locate: () => Promise.resolve({ kind: "empty" }),
    sendToTerminal: () => Promise.reject(new HerdrRpcError(-32000, "unavailable", { kind: "unavailable" })),
  });
  expect(await hErr.ownerSendService.sendMessage({ agentId: AGENT_1, expectedStatus: "idle", text: "fail" })).toMatchObject({
    ok: false, code: "TERMINAL_NOT_READY",
  });
  hErr.stagedImages.close(); hErr.conversationService.close(); hErr.store.close();
});

it("Review3 #3: blocks remote codex with dead PID and fails-closed when remote process check is unreachable", async () => {
  // Remote codex (unsupported by conversation reader!) with DEAD foreground PID -> must check remote process & return 409!
  const hCodex = makeFullHarness({
    runtime: makeRuntime({ agentId: REMOTE_AGENT, provider: "codex", status: "new_reply", herdrState: "done", fgPid: 4242 }),
    locate: () => Promise.resolve({ kind: "unsupported" }),
    execOnMachine: () => Promise.resolve(fakeHcExecResult({ stdout: "DEAD\n", ms: 5 })),
  });
  const r1 = await hCodex.ownerSendService.sendMessage({ agentId: REMOTE_AGENT, expectedStatus: "new_reply", text: "ls" });
  expect(r1).toMatchObject({ ok: false, code: "AGENT_STATUS_NOT_SENDABLE" });
  expect(hCodex.sendMock).not.toHaveBeenCalled();
  hCodex.stagedImages.close(); hCodex.conversationService.close(); hCodex.store.close();

  // Remote claude_code where remote exec fails / unreachable -> must fail-closed (503 MACHINE_UNREACHABLE), NEVER 200!
  const hUnreach = makeFullHarness({
    runtime: makeRuntime({ agentId: REMOTE_AGENT, provider: "claude_code", status: "new_reply", herdrState: "done", fgPid: 4242 }),
    locate: () => Promise.resolve({ kind: "unreachable" }),
    execOnMachine: () => Promise.resolve(fakeHcExecResult({ code: 127, stderr: "exec failed", ms: 5 })),
  });
  const r2 = await hUnreach.ownerSendService.sendMessage({ agentId: REMOTE_AGENT, expectedStatus: "new_reply", text: "ls" });
  expect(r2).toMatchObject({ ok: false, code: "MACHINE_UNREACHABLE" });
  expect(hUnreach.sendMock).not.toHaveBeenCalled();
  hUnreach.stagedImages.close(); hUnreach.conversationService.close(); hUnreach.store.close();
});
