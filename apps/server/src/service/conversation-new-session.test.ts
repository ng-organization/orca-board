import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentIdSchema,
  ConversationSessionIdSchema,
  LOCAL_MACHINE_CODE,
  OutboundMessageIdSchema,
  RemoteRepoProjectIdSchema,
  TerminalIdSchema,
  type ConversationEvent,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionLocateResult } from "../adapters/conversation-types.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { PerMachineSerialQueue } from "../adapters/remote-file-slice-reader.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import type { AgentLifecycleEvent, AgentLifecycleListener, AgentRuntimeTarget, BoardService } from "./board-service.ts";
import { createConversationService } from "./conversation-service.ts";

const createdDirs: string[] = [];
const AGENT_1 = AgentIdSchema.parse("m1:t1");
const PROJECT_ID = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

function makeAgyRuntime(): AgentRuntimeTarget {
  const terminal: HerdrTerminal = {
    address: "t1", name: "agy-fresh", parent: null, labels: {}, argv: ["agy"], state: "live",
    cwd: "/workspace/demo", created_ms: 1700000000000, title: "", turn: 1, reported: true,
    pid: process.pid, foreground: { name: "agy", pid: process.pid, argv: ["agy"], cwd: "/workspace/demo" },
    status: { state: "idle" },
  };
  return {
    summary: {
      id: AGENT_1, terminalId: TerminalIdSchema.parse(AGENT_1), machineCode: LOCAL_MACHINE_CODE,
      machineLabel: "local", projectId: PROJECT_ID, name: "agy-fresh", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "agy",
      status: "idle", waitingKind: null, statusSince: "2026-12-06T10:00:00.000Z", activity: null, turnSeq: 1,
    },
    project: { kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "demo" },
    terminal, hcAddress: "t1",
    machineInfo: { machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineLabel: "board-host", machineConnected: true },
  };
}

function makeTailHarness(locate: () => Promise<SessionLocateResult>) {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const listeners = new Set<AgentLifecycleListener>();
  const runtime = makeAgyRuntime();
  const herdrClient: HerdrClientPort = {
    start: vi.fn(), listMachines: vi.fn(), listTerminals: vi.fn(), readTerminalScreen: vi.fn(),
    putTerminalFile: vi.fn(), interruptTerminal: vi.fn(),
    execOnMachine: vi.fn(), isConnected: () => true, close: vi.fn(),
  };
  const boardService: BoardService = {
    start: vi.fn(), stop: vi.fn(), listAgents: vi.fn(), markAgentRead: vi.fn(),
    subscribeEvents: vi.fn(), listMachineStates: vi.fn(), pollMachinesOnce: vi.fn(),
    pruneExpiredCrashesOnce: vi.fn(), getAgentRuntime: (id) => (id === AGENT_1 ? runtime : null),
    getTerminalRuntime: vi.fn(), notifyConversationUpdated: vi.fn(),
    onAgentLifecycleChange: (fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    readTerminalScreen: vi.fn(), watchTerminalScreen: vi.fn(),
  };
  const service = createConversationService({
    boardService, herdrClient, store, sessionLocator: { locate }, logger: createNoopLogger(),
    remoteQueue: new PerMachineSerialQueue(), remoteExecTimeoutSeconds: 5,
    homeDir: "/home/dev", now: () => new Date("2026-12-06T10:10:00.000Z"),
  });
  return {
    service, store,
    emitLifecycle: (ev: AgentLifecycleEvent) => { for (const fn of listeners) fn(ev); },
  };
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

it("Review2 #1a: subscribing to fresh empty agy then sending first message streams first turn and confirms read", async () => {
  const dir = makeTempDir("orca-fresh-agy-");
  const file = join(dir, "transcript.jsonl");
  let state: SessionLocateResult = { kind: "empty" };
  let firstLocateDone: () => void = () => undefined;
  const firstPollPromise = new Promise<void>((resolve) => { firstLocateDone = resolve; });

  const h = makeTailHarness(() => {
    const res = state;
    if (res.kind === "empty") firstLocateDone();
    return Promise.resolve(res);
  });

  const ac = new AbortController();
  const sub = h.service.subscribeConversation(AGENT_1, undefined, ac.signal);
  if (!sub.ok) throw new Error("subscribe failed");
  const iter = sub.stream[Symbol.asyncIterator]();

  await firstPollPromise;
  const wm = await h.service.capturePreSendWatermark(AGENT_1);
  const msgId = OutboundMessageIdSchema.parse("msg:firstturn01");
  h.service.trackOutboundMessage({
    agentId: AGENT_1, messageId: msgId, text: "hello first turn",
    stagedImagePaths: [], preSendSessionId: wm.sessionId, preSendByteOffset: wm.byteOffset,
  });

  // agy opens lock and writes first USER_INPUT + PLANNER_RESPONSE before next poll
  appendFileSync(
    file,
    `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>hello first turn</USER_REQUEST>" })}\n${JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "hi there!" })}\n`,
    "utf8",
  );
  state = {
    kind: "located",
    session: { provider: "agy", sessionId: ConversationSessionIdSchema.parse("conv-first"), filePath: file, fullFilePath: null, fileExists: true },
  };
  h.emitLifecycle({ kind: "updated", agentId: AGENT_1, status: "working", turnSeq: 2 });

  const events: ConversationEvent[] = [];
  for (let i = 0; i < 2; i += 1) {
    const next = await iter.next();
    if (next.done !== true) events.push(next.value);
  }
  expect(events[0]).toMatchObject({
    kind: "conversation_blocks_appended",
    blocks: [
      { kind: "owner_message", text: "hello first turn" },
      { kind: "assistant_reply", text: "hi there!" },
    ],
  });
  expect(events[1]).toMatchObject({ kind: "conversation_delivery_updated", messageId: msgId, deliveryState: "read" });

  ac.abort(); await iter.return();
  h.service.close(); h.store.close();
});

it("Review2 #1b: /clear switching to brand-new session during subscribe streams opening blocks and confirms read", async () => {
  const dir = makeTempDir("orca-clear-switch-");
  const f1 = join(dir, "s1.jsonl");
  const f2 = join(dir, "s2-brand-new.jsonl");
  writeFileSync(f1, `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "old turn" })}\n`, "utf8");

  let active: SessionLocateResult = {
    kind: "located",
    session: { provider: "agy", sessionId: ConversationSessionIdSchema.parse("s1"), filePath: f1, fullFilePath: null, fileExists: true },
  };
  let firstLocateDone: () => void = () => undefined;
  const firstPollPromise = new Promise<void>((resolve) => { firstLocateDone = resolve; });

  const h = makeTailHarness(() => {
    firstLocateDone();
    return Promise.resolve(active);
  });

  const ac = new AbortController();
  const sub = h.service.subscribeConversation(AGENT_1, undefined, ac.signal);
  if (!sub.ok) throw new Error("subscribe failed");
  const iter = sub.stream[Symbol.asyncIterator]();
  await firstPollPromise;

  const wm = await h.service.capturePreSendWatermark(AGENT_1);
  const msgId = OutboundMessageIdSchema.parse("msg:afterclear1");
  h.service.trackOutboundMessage({
    agentId: AGENT_1, messageId: msgId, text: "start fresh",
    stagedImagePaths: [], preSendSessionId: wm.sessionId, preSendByteOffset: wm.byteOffset,
  });

  // /clear switches to brand-new session s2 with opening turn already written before next poll
  appendFileSync(
    f2,
    `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "start fresh" })}\n${JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "fresh reply" })}\n`,
    "utf8",
  );
  active = {
    kind: "located",
    session: { provider: "agy", sessionId: ConversationSessionIdSchema.parse("s2-brand-new"), filePath: f2, fullFilePath: null, fileExists: true },
  };
  h.emitLifecycle({ kind: "updated", agentId: AGENT_1, status: "working", turnSeq: 2 });

  const events: ConversationEvent[] = [];
  for (let i = 0; i < 3; i += 1) {
    const next = await iter.next();
    if (next.done !== true) events.push(next.value);
  }
  expect(events.map((e) => e.kind)).toEqual([
    "conversation_session_switched",
    "conversation_blocks_appended",
    "conversation_delivery_updated",
  ]);
  expect(events[1]).toMatchObject({
    kind: "conversation_blocks_appended",
    blocks: [
      { kind: "owner_message", text: "start fresh" },
      { kind: "assistant_reply", text: "fresh reply" },
    ],
  });
  expect(events[2]).toMatchObject({ kind: "conversation_delivery_updated", messageId: msgId, deliveryState: "read" });

  ac.abort(); await iter.return();
  h.service.close(); h.store.close();
});
