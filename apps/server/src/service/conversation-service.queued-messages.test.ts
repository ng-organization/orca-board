import {
  AgentIdSchema,
  ConversationSessionIdSchema,
  LOCAL_MACHINE_CODE,
  OutboundMessageIdSchema,
  RemoteRepoProjectIdSchema,
  TerminalIdSchema,
  type AgentId,
  type ConversationEvent,
  type Identity,
  type OutboundMessageId,
} from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import type { SessionLocateResult, SessionLocatorPort } from "../adapters/conversation-types.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { FileRangeResult, FileSliceReaderPort, FileStatResult } from "../adapters/local-file-slice-reader.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { PerMachineSerialQueue } from "../adapters/remote-file-slice-reader.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import type { AgentLifecycleListener, AgentRuntimeTarget, BoardService } from "./board-service.ts";
import { createConversationService } from "./conversation-service.ts";

const AGENT_1 = AgentIdSchema.parse("m1:t1");
const SESSION_ID = ConversationSessionIdSchema.parse("sess-609-queue");
const PROJECT_ID = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");
const OWNER: Identity = { kind: "owner" };
const SID = "00000000-0000-4000-8000-000000000000";
const FILE_PATH = "/tmp/fake/claude-queue-session.jsonl";

const QueuedItemProbeSchema = z.object({ id: z.string(), text: z.string() });
const QueuedContainerProbeSchema = z.object({
  queuedMessages: z.array(QueuedItemProbeSchema).optional(),
});
const QueueUpdatedEventProbeSchema = z.object({
  kind: z.literal("conversation_queue_updated"),
  sessionId: z.string(),
  queuedMessages: z.array(QueuedItemProbeSchema),
});

function createMemoryFileReader(files: ReadonlyMap<string, string>): FileSliceReaderPort {
  return {
    statFile(filePath: string): Promise<FileStatResult> {
      const text = files.get(filePath);
      if (text === undefined) {
        return Promise.resolve({ exists: false, inode: "", sizeBytes: 0, mtimeMs: 0 });
      }
      return Promise.resolve({ exists: true, inode: `mem:${filePath}`, sizeBytes: Buffer.byteLength(text, "utf8"), mtimeMs: 1_700_000_000_000 });
    },
    readRange(filePath: string, offsetBytes: number, maxBytes: number): Promise<FileRangeResult> {
      const text = files.get(filePath);
      if (text === undefined) {
        return Promise.resolve({ exists: false, inode: "", sizeBytes: 0, offsetBytes: 0, bytes: Buffer.alloc(0) });
      }
      const buf = Buffer.from(text, "utf8");
      const start = Math.max(0, Math.min(buf.length, offsetBytes));
      const end = Math.min(buf.length, start + Math.max(0, maxBytes));
      return Promise.resolve({ exists: true, inode: `mem:${filePath}`, sizeBytes: buf.length, offsetBytes: start, bytes: buf.subarray(start, end) });
    },
    readTail(filePath: string, maxBytes: number): Promise<FileRangeResult> {
      const text = files.get(filePath);
      if (text === undefined) {
        return Promise.resolve({ exists: false, inode: "", sizeBytes: 0, offsetBytes: 0, bytes: Buffer.alloc(0) });
      }
      const buf = Buffer.from(text, "utf8");
      const start = Math.max(0, buf.length - Math.max(0, maxBytes));
      return Promise.resolve({ exists: true, inode: `mem:${filePath}`, sizeBytes: buf.length, offsetBytes: start, bytes: buf.subarray(start) });
    },
  };
}

function makeRuntime(agentId: AgentId): AgentRuntimeTarget {
  const terminal: HerdrTerminal = {
    address: "t1", name: "worker", parent: null, labels: {}, argv: ["claude"],
    state: "live", cwd: "/workspace/demo", created_ms: 1_700_000_000_000,
    title: "", turn: 1, reported: true, pid: 100, status: { state: "working" },
  };
  return {
    summary: {
      id: agentId, terminalId: TerminalIdSchema.parse(agentId), machineCode: LOCAL_MACHINE_CODE,
      machineLabel: "local", projectId: PROJECT_ID, name: "worker", parentTerminalId: null, roleLabel: null,
      groupLabel: null, provider: "claude_code", status: "working", waitingKind: null,
      statusSince: "2026-12-06T10:00:00.000Z", activity: null, turnSeq: 1,
    },
    project: { kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "demo" },
    terminal, hcAddress: "t1",
    machineInfo: { machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineLabel: "board-host", machineConnected: true },
  };
}

function makeHarness(initialRecords: readonly Readonly<Record<string, unknown>>[]) {
  const files = new Map<string, string>([
    [FILE_PATH, `${initialRecords.map((r) => JSON.stringify(r)).join("\n")}\n`],
  ]);
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const runtime = makeRuntime(AGENT_1);
  const listeners = new Set<AgentLifecycleListener>();
  const locateRes: SessionLocateResult = {
    kind: "located",
    session: { provider: "claude_code", sessionId: SESSION_ID, filePath: FILE_PATH, fullFilePath: null, fileExists: true },
  };
  const sessionLocator: SessionLocatorPort = { locate: () => Promise.resolve(locateRes) };
  const herdrClient: HerdrClientPort = {
    start: vi.fn(), listMachines: vi.fn(), listTerminals: vi.fn(), readTerminalScreen: vi.fn(),
    putTerminalFile: vi.fn(), interruptTerminal: vi.fn(), execOnMachine: vi.fn(),
    isConnected: () => true, close: vi.fn(),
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
    boardService, herdrClient, store, sessionLocator, logger: createNoopLogger(),
    localFileReader: createMemoryFileReader(files), remoteQueue: new PerMachineSerialQueue(),
    remoteExecTimeoutSeconds: 5, homeDir: "/home/dev",
    now: () => new Date("2026-12-06T10:10:00.000Z"),
  });
  const appendRecords = (records: readonly Readonly<Record<string, unknown>>[]): void => {
    const prev = files.get(FILE_PATH) ?? "";
    files.set(FILE_PATH, `${prev}${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
  };
  const emitUpdate = (turnSeq: number): void => {
    for (const fn of listeners) fn({ kind: "updated", agentId: AGENT_1, status: "working", turnSeq });
  };
  return { service, store, appendRecords, emitUpdate };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
}

function hasAssistantMarker(event: ConversationEvent, marker: string): boolean {
  return (
    event.kind === "conversation_blocks_appended" &&
    event.blocks.some((b) => b.kind === "assistant_reply" && b.text === marker)
  );
}

async function collectUntilMarker(
  iter: AsyncIterator<ConversationEvent, void, void>,
  marker: string,
): Promise<readonly ConversationEvent[]> {
  const collected: ConversationEvent[] = [];
  for (let guard = 0; guard < 30; guard += 1) {
    const next = await iter.next();
    if (next.done === true) break;
    collected.push(next.value);
    if (hasAssistantMarker(next.value, marker)) break;
  }
  return collected;
}

function readQueuedItems(output: unknown): readonly { readonly id: string; readonly text: string }[] {
  const parsed = QueuedContainerProbeSchema.safeParse(output);
  return parsed.success ? (parsed.data.queuedMessages ?? []) : [];
}

function readQueueUpdatedEvents(events: readonly unknown[]) {
  const out: { readonly sessionId: string; readonly queuedMessages: readonly { readonly id: string; readonly text: string }[] }[] = [];
  for (const ev of events) {
    const parsed = QueueUpdatedEventProbeSchema.safeParse(ev);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

function hasOwnerMessageBlock(events: readonly ConversationEvent[], expectedText: string): boolean {
  return events.some(
    (ev) =>
      ev.kind === "conversation_blocks_appended" &&
      ev.blocks.some((block) => block.kind === "owner_message" && block.text === expectedText),
  );
}

function hasDeliveryRead(events: readonly ConversationEvent[], messageId: OutboundMessageId): boolean {
  return events.some(
    (ev) =>
      ev.kind === "conversation_delivery_updated" &&
      ev.messageId === messageId &&
      ev.deliveryState === "read",
  );
}

const BASE_USER_TURN = {
  type: "user", timestamp: "2026-01-01T00:00:01.000Z", sessionId: SID, isSidechain: false,
  message: { role: "user", content: "Start working on task" },
};

const TASK_NOTIF_ENQUEUE = {
  type: "queue-operation", operation: "enqueue", timestamp: "2026-01-01T00:00:02.000Z", sessionId: SID,
  content: "<task-notification><task-id>bg-1</task-id><status>completed</status></task-notification>",
};

it("[AC-3] returns unwrapped human queuedMessages in conversations.get, filters task-notification, and clears after consumption", async () => {
  const pasted = 'Queued:\n<pasted_content id="q1">Line 1\nLine 2</pasted_content id="q1">';
  const h = makeHarness([
    BASE_USER_TURN,
    TASK_NOTIF_ENQUEUE,
    { type: "queue-operation", operation: "enqueue", timestamp: "2026-01-01T00:00:03.000Z", sessionId: SID, content: pasted },
  ]);
  try {
    const before = await h.service.getConversation(OWNER, { agentId: AGENT_1 });
    if (!before.ok || before.output.mode !== "conversation") throw new Error("expected conversation");
    expect(readQueuedItems(before.output)).toEqual([expect.objectContaining({ text: "Queued:\nLine 1\nLine 2" })]);

    h.appendRecords([
      { type: "queue-operation", operation: "popAll", timestamp: "2026-01-01T00:00:04.000Z", sessionId: SID },
    ]);
    const afterPopAll = await h.service.getConversation(OWNER, { agentId: AGENT_1 });
    if (!afterPopAll.ok || afterPopAll.output.mode !== "conversation") throw new Error("expected conversation");
    expect(readQueuedItems(afterPopAll.output)).toEqual([]);
  } finally {
    h.service.close();
    h.store.close();
  }
});

it("[AC-3] streams conversation_queue_updated on enqueue and clears on absorbed_mid_turn + queued_command with delivery read", async () => {
  const h = makeHarness([BASE_USER_TURN]);
  const ac = new AbortController();
  const sub = h.service.subscribeConversation(AGENT_1, undefined, ac.signal);
  if (!sub.ok) throw new Error("expected subscription");
  const iter = sub.stream[Symbol.asyncIterator]();
  try {
    await flushMicrotasks();
    const wm = await h.service.capturePreSendWatermark(AGENT_1);
    const msgId = OutboundMessageIdSchema.parse("msg:aaaa1111bbbb");
    const plainText = "Mid-turn note:\nRow 1\nRow 2";
    const pasted = 'Mid-turn note:\n<pasted_content id="m9">Row 1\nRow 2</pasted_content id="m9">';
    h.service.trackOutboundMessage({
      agentId: AGENT_1, messageId: msgId, text: plainText, stagedImagePaths: [],
      preSendSessionId: wm.sessionId, preSendByteOffset: wm.byteOffset,
    });
    await flushMicrotasks();

    h.appendRecords([
      TASK_NOTIF_ENQUEUE,
      { type: "queue-operation", operation: "enqueue", timestamp: "2026-01-01T00:00:03.000Z", sessionId: SID, content: pasted },
    ]);
    h.emitUpdate(2);
    await flushMicrotasks();

    h.appendRecords([
      { type: "queue-operation", operation: "remove", reason: "absorbed_mid_turn", content: pasted, timestamp: "2026-01-01T00:00:04.000Z", sessionId: SID },
      {
        type: "attachment", timestamp: "2026-01-01T00:00:04.100Z", isSidechain: false, sessionId: SID,
        attachment: { type: "queued_command", prompt: pasted, origin: { kind: "human" }, commandMode: "prompt", timestamp: "2026-01-01T00:00:03.000Z" },
      },
      { type: "assistant", timestamp: "2026-01-01T00:00:05.000Z", isSidechain: false, message: { role: "assistant", content: [{ type: "text", text: "DONE_ABSORBED" }] } },
    ]);
    h.emitUpdate(3);
    const events = await collectUntilMarker(iter, "DONE_ABSORBED");

    const queueEvents = readQueueUpdatedEvents(events);
    expect(queueEvents.some((ev) => ev.queuedMessages.length === 1 && ev.queuedMessages[0]?.text === plainText)).toBe(true);
    expect(queueEvents[queueEvents.length - 1]?.queuedMessages).toEqual([]);
    expect(hasOwnerMessageBlock(events, plainText)).toBe(true);
    expect(hasDeliveryRead(events, msgId)).toBe(true);
  } finally {
    ac.abort();
    await iter.return();
    h.service.close();
    h.store.close();
  }
});

it("[AC-3] streams conversation_queue_updated on enqueue and clears on dequeue + standard user record with delivery read", async () => {
  const h = makeHarness([BASE_USER_TURN]);
  const ac = new AbortController();
  const sub = h.service.subscribeConversation(AGENT_1, undefined, ac.signal);
  if (!sub.ok) throw new Error("expected subscription");
  const iter = sub.stream[Symbol.asyncIterator]();
  try {
    await flushMicrotasks();
    const wm = await h.service.capturePreSendWatermark(AGENT_1);
    const msgId = OutboundMessageIdSchema.parse("msg:cccc2222dddd");
    const plainText = "After-turn request";
    h.service.trackOutboundMessage({
      agentId: AGENT_1, messageId: msgId, text: plainText, stagedImagePaths: [],
      preSendSessionId: wm.sessionId, preSendByteOffset: wm.byteOffset,
    });
    await flushMicrotasks();

    h.appendRecords([
      { type: "queue-operation", operation: "enqueue", timestamp: "2026-01-01T00:00:03.000Z", sessionId: SID, content: plainText },
    ]);
    h.emitUpdate(2);
    await flushMicrotasks();

    h.appendRecords([
      { type: "queue-operation", operation: "dequeue", timestamp: "2026-01-01T00:00:04.000Z", sessionId: SID },
      { type: "user", timestamp: "2026-01-01T00:00:04.100Z", isSidechain: false, sessionId: SID, message: { role: "user", content: plainText } },
      { type: "assistant", timestamp: "2026-01-01T00:00:05.000Z", isSidechain: false, message: { role: "assistant", content: [{ type: "text", text: "DONE_DEQUEUED" }] } },
    ]);
    h.emitUpdate(3);
    const events = await collectUntilMarker(iter, "DONE_DEQUEUED");

    const queueEvents = readQueueUpdatedEvents(events);
    expect(queueEvents.some((ev) => ev.queuedMessages.length === 1 && ev.queuedMessages[0]?.text === plainText)).toBe(true);
    expect(queueEvents[queueEvents.length - 1]?.queuedMessages).toEqual([]);
    expect(hasOwnerMessageBlock(events, plainText)).toBe(true);
    expect(hasDeliveryRead(events, msgId)).toBe(true);
  } finally {
    ac.abort();
    await iter.return();
    h.service.close();
    h.store.close();
  }
});
