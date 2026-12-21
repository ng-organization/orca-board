import {
  AgentIdSchema, CONVERSATION_TEXT_PREVIEW_MAX_CHARS, ConversationBlockIdSchema,
  ConversationSessionIdSchema, LOCAL_MACHINE_CODE, OutboundMessageIdSchema,
  OutputRefIdSchema, RemoteRepoProjectIdSchema, TerminalIdSchema,
  type ConversationEvent, type Identity,
} from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import { truncateConversationText } from "../adapters/block-sanitizer.ts";
import { createClaudeConversationReader } from "../adapters/claude-reader.ts";
import type { LocatedSession, ParseLineContext } from "../adapters/conversation-types.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { JsonlLineSlice } from "../adapters/jsonl-cursor-reader.ts";
import type { FileSliceReaderPort } from "../adapters/local-file-slice-reader.ts";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import { PerMachineSerialQueue } from "../adapters/remote-file-slice-reader.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import type { AgentLifecycleListener, AgentRuntimeTarget, BoardService } from "./board-service.ts";
import { ConversationOutputStore } from "./conversation-output-store.ts";
import { applyJsonlLinesToState, createBlockStreamState } from "./conversation-parser.ts";
import {
  enqueueActiveQueuedEntry, enrichQueuedMessagesWithOutboundIds, type ActiveQueuedEntry,
} from "./conversation-queue-state.ts";
import { createConversationService } from "./conversation-service.ts";
import { ActiveConversationTail } from "./conversation-tail.ts";
import { DeliveryMatcher } from "./delivery-matcher.ts";

const AGENT = AgentIdSchema.parse("m1:t9");
const SESSION = ConversationSessionIdSchema.parse("sess-queue-boundary");
const PROJECT = RemoteRepoProjectIdSchema.parse("repo:abcdef0123456789abcdef01");
const OWNER: Identity = { kind: "owner" };
const PATH = "/tmp/fake/boundary.jsonl";

function serializeLines(rows: readonly Readonly<Record<string, unknown>>[]): string {
  return rows.length === 0 ? "" : `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`;
}

function makeSlices(rows: readonly Readonly<Record<string, unknown>>[]): readonly JsonlLineSlice[] {
  let cursor = 0;
  return rows.map((row) => {
    const lineText = JSON.stringify(row);
    const startOffset = cursor;
    cursor += Buffer.byteLength(`${lineText}\n`, "utf8");
    return { text: lineText, startOffset, endOffset: cursor, oversized: false };
  });
}

function makeInMemorySliceReader(getText: () => string): FileSliceReaderPort {
  return {
    statFile: (filePath) => {
      const raw = filePath.length > 0 ? getText() : "";
      return Promise.resolve({ exists: true, inode: "ino:boundary", sizeBytes: Buffer.byteLength(raw, "utf8"), mtimeMs: 1_000 });
    },
    readRange: (filePath, offset, max) => {
      const buf = Buffer.from(filePath.length > 0 ? getText() : "", "utf8");
      const from = Math.max(0, Math.min(buf.length, offset));
      return Promise.resolve({ exists: true, inode: "ino:boundary", sizeBytes: buf.length, offsetBytes: from, bytes: buf.subarray(from, Math.min(buf.length, from + max)) });
    },
    readTail: (filePath, max) => {
      const buf = Buffer.from(filePath.length > 0 ? getText() : "", "utf8");
      const from = Math.max(0, buf.length - max);
      return Promise.resolve({ exists: true, inode: "ino:boundary", sizeBytes: buf.length, offsetBytes: from, bytes: buf.subarray(from) });
    },
  };
}

function buildTargetRuntime(): AgentRuntimeTarget {
  return {
    summary: {
      id: AGENT, terminalId: TerminalIdSchema.parse(AGENT), machineCode: LOCAL_MACHINE_CODE,
      machineLabel: "local", projectId: PROJECT, name: "boundary-worker", parentTerminalId: null,
      roleLabel: null, groupLabel: null, provider: "claude_code", status: "working", waitingKind: null,
      statusSince: "2026-12-10T00:00:00.000Z", activity: null, turnSeq: 1,
    },
    project: { kind: "remote_repo", id: PROJECT, machineCode: null, name: "boundary" },
    terminal: {
      address: "t9", name: "boundary-worker", parent: null, labels: {}, argv: ["claude"],
      state: "live", cwd: "/workspace/boundary", created_ms: 1_700_000_000_000,
      title: "", turn: 1, reported: true, pid: 222, status: { state: "working" },
    },
    hcAddress: "t9",
    machineInfo: { machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineLabel: "board-host", machineConnected: true },
  };
}

async function drainTailUntilAssistant(tail: ActiveConversationTail): Promise<readonly ConversationEvent[]> {
  const ac = new AbortController();
  const iter = tail.subscribe(undefined, ac.signal)[Symbol.asyncIterator]();
  const frames: ConversationEvent[] = [];
  try {
    for (let i = 0; i < 15; i += 1) {
      const step = await iter.next();
      if (step.done === true) break;
      frames.push(step.value);
      if (step.value.kind === "conversation_blocks_appended" && step.value.blocks.some((b) => b.kind === "assistant_reply")) break;
    }
  } finally {
    ac.abort();
    await iter.return();
    tail.dispose();
  }
  return frames;
}

it("[Fix-1] rewinds cold-start ActiveConversationTail cursor without duplicating warmup queue entries or double-deducting", async () => {
  const preContent = serializeLines([
    { type: "user", timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "Initial request" } },
    { type: "queue-operation", operation: "enqueue", timestamp: "2026-01-01T00:00:02.000Z", content: "Pre-existing queued prompt" },
  ]);
  const fullContent = `${preContent}${serializeLines([
    { type: "queue-operation", operation: "enqueue", timestamp: "2026-01-01T00:00:03.000Z", content: "Newly sent queued prompt" },
    { type: "queue-operation", operation: "remove", timestamp: "2026-01-01T00:00:04.000Z", content: "Pre-existing queued prompt" },
    { type: "attachment", timestamp: "2026-01-01T00:00:04.100Z", isSidechain: false, attachment: { type: "queued_command", prompt: "Pre-existing queued prompt", origin: { kind: "human" }, commandMode: "prompt" } },
    { type: "assistant", timestamp: "2026-01-01T00:00:05.000Z", message: { role: "assistant", content: [{ type: "text", text: "TAIL_REWIND_DONE" }] } },
  ])}`;
  const matcher = new DeliveryMatcher("/home/dev");
  const msgId = OutboundMessageIdSchema.parse("msg:10101010aaaa");
  matcher.track({
    messageId: msgId, agentId: AGENT, text: "Newly sent queued prompt", stagedImagePaths: [],
    preSendSessionId: SESSION, preSendByteOffset: Buffer.byteLength(preContent, "utf8"), createdAtMs: 1_000,
  });
  const located: LocatedSession = { provider: "claude_code", sessionId: SESSION, filePath: PATH, fullFilePath: null, fileExists: true };
  const runtime = buildTargetRuntime();
  const reader = createClaudeConversationReader();
  const fileReader = makeInMemorySliceReader(() => fullContent);
  const tail = new ActiveConversationTail({
    agentId: AGENT, logger: createNoopLogger(), outputStore: new ConversationOutputStore(),
    deliveryMatcher: matcher, homeDir: "/home/dev", now: () => new Date(2_000),
    getRuntime: () => runtime, locateSession: () => Promise.resolve({ kind: "located", session: located }),
    getFileReader: () => fileReader, getProviderReader: () => reader,
    persistSession: () => undefined, snapshotKnownSessionIds: () => [SESSION],
    onConversationSeqAdvanced: () => undefined, onEmpty: () => undefined,
  });
  const frames = await drainTailUntilAssistant(tail);
  const queueFrames = frames.filter((f): f is Extract<ConversationEvent, { readonly kind: "conversation_queue_updated" }> => f.kind === "conversation_queue_updated");
  expect(queueFrames[queueFrames.length - 1]?.queuedMessages).toEqual([
    expect.objectContaining({ text: "Newly sent queued prompt", outboundMessageId: msgId }),
  ]);

  const entries: ActiveQueuedEntry[] = [];
  const dupId = ConversationBlockIdSchema.parse("cl_q_99_0");
  const eff = { kind: "queue_enqueue" as const, id: dupId, isHuman: true as const, text: "Once", rawOwnerText: "Once", timestamp: null };
  expect(enqueueActiveQueuedEntry({ entries, eff, agentId: AGENT, sessionId: SESSION, lineStartOffset: 99, deliveryMatcher: null, nowMs: 2_000 })).toBe(true);
  expect(enqueueActiveQueuedEntry({ entries, eff, agentId: AGENT, sessionId: SESSION, lineStartOffset: 99, deliveryMatcher: null, nowMs: 2_000 })).toBe(false);
  expect(entries).toHaveLength(1);
});

it("[Fix-2] keeps the second identical queued prompt when the first is consumed via remove+queued_command or dequeue+user", () => {
  const reader = createClaudeConversationReader();
  const stateAbsorbed = createBlockStreamState();
  applyJsonlLinesToState({
    lines: makeSlices([
      { type: "queue-operation", operation: "enqueue", timestamp: "2026-01-01T00:00:01.000Z", content: "Repeat check" },
      { type: "queue-operation", operation: "enqueue", timestamp: "2026-01-01T00:00:02.000Z", content: "Repeat check" },
      { type: "queue-operation", operation: "remove", reason: "absorbed_mid_turn", content: "Repeat check", timestamp: "2026-01-01T00:00:03.000Z" },
      { type: "attachment", timestamp: "2026-01-01T00:00:03.100Z", isSidechain: false, attachment: { type: "queued_command", prompt: "Repeat check", origin: { kind: "human" }, commandMode: "prompt" } },
    ]),
    state: stateAbsorbed, reader, agentId: AGENT, sessionId: SESSION,
    filePath: PATH, fullFilePath: null, outputStore: new ConversationOutputStore(),
    deliveryMatcher: null, homeDir: "/home/dev", nowMs: 2_000,
  });
  expect(enrichQueuedMessagesWithOutboundIds({ entries: stateAbsorbed.queuedEntries, deliveryMatcher: null, agentId: AGENT, sessionId: SESSION, nowMs: 2_000 })).toEqual([
    expect.objectContaining({ text: "Repeat check" }),
  ]);

  const stateDequeued = createBlockStreamState();
  applyJsonlLinesToState({
    lines: makeSlices([
      { type: "queue-operation", operation: "enqueue", timestamp: "2026-01-01T00:00:01.000Z", content: "Same turn prompt" },
      { type: "queue-operation", operation: "enqueue", timestamp: "2026-01-01T00:00:02.000Z", content: "Same turn prompt" },
      { type: "queue-operation", operation: "dequeue", timestamp: "2026-01-01T00:00:03.000Z" },
      { type: "user", timestamp: "2026-01-01T00:00:03.100Z", message: { role: "user", content: "Same turn prompt" } },
    ]),
    state: stateDequeued, reader, agentId: AGENT, sessionId: SESSION,
    filePath: PATH, fullFilePath: null, outputStore: new ConversationOutputStore(),
    deliveryMatcher: null, homeDir: "/home/dev", nowMs: 2_000,
  });
  expect(enrichQueuedMessagesWithOutboundIds({ entries: stateDequeued.queuedEntries, deliveryMatcher: null, agentId: AGENT, sessionId: SESSION, nowMs: 2_000 })).toEqual([
    expect.objectContaining({ text: "Same turn prompt" }),
  ]);
});

it("[Fix-3] pops background <task-notification> FIFO placeholder on headless dequeue without dropping subsequent human entry", () => {
  const state = createBlockStreamState();
  const applied = applyJsonlLinesToState({
    lines: makeSlices([
      { type: "queue-operation", operation: "enqueue", timestamp: "2026-01-01T00:00:01.000Z", content: "<task-notification><task-id>t-1</task-id><status>completed</status></task-notification>" },
      { type: "queue-operation", operation: "enqueue", timestamp: "2026-01-01T00:00:02.000Z", content: "Human queued question" },
      { type: "queue-operation", operation: "dequeue", timestamp: "2026-01-01T00:00:03.000Z" },
    ]),
    state, reader: createClaudeConversationReader(), agentId: AGENT, sessionId: SESSION,
    filePath: PATH, fullFilePath: null, outputStore: new ConversationOutputStore(),
    deliveryMatcher: null, homeDir: "/home/dev", nowMs: 2_000,
  });
  expect(enrichQueuedMessagesWithOutboundIds({ entries: state.queuedEntries, deliveryMatcher: null, agentId: AGENT, sessionId: SESSION, nowMs: 2_000 })).toEqual([
    expect.objectContaining({ text: "Human queued question" }),
  ]);
  const snapshots = applied.segments.map((s) => s.queueSnapshot).filter((s) => s !== null);
  expect(snapshots).toEqual([[expect.objectContaining({ text: "Human queued question" })]]);
});

it("[Fix-5] respects real lineStartOffset watermarks in enrichQueuedMessagesWithOutboundIds and prevents duplicate binding", () => {
  const slices = makeSlices([
    { type: "queue-operation", operation: "enqueue", timestamp: "2026-01-01T00:00:01.000Z", content: "Ping" },
    { type: "queue-operation", operation: "enqueue", timestamp: "2026-01-01T00:00:02.000Z", content: "Ping" },
  ]);
  const state = createBlockStreamState();
  applyJsonlLinesToState({
    lines: slices, state, reader: createClaudeConversationReader(), agentId: AGENT, sessionId: SESSION,
    filePath: PATH, fullFilePath: null, outputStore: new ConversationOutputStore(),
    deliveryMatcher: null, homeDir: "/home/dev", nowMs: 2_000,
  });
  const matcherLater = new DeliveryMatcher("/home/dev");
  matcherLater.track({
    messageId: OutboundMessageIdSchema.parse("msg:99990000aaaa"), agentId: AGENT, text: "Ping", stagedImagePaths: [],
    preSendSessionId: SESSION, preSendByteOffset: (slices[1]?.endOffset ?? 0) + 50, createdAtMs: 1_500,
  });
  expect(enrichQueuedMessagesWithOutboundIds({ entries: state.queuedEntries, deliveryMatcher: matcherLater, agentId: AGENT, sessionId: SESSION, nowMs: 2_000 }).map((q) => q.outboundMessageId)).toEqual([undefined, undefined]);

  const matcherSingle = new DeliveryMatcher("/home/dev");
  const singleMsgId = OutboundMessageIdSchema.parse("msg:88881111bbbb");
  matcherSingle.track({
    messageId: singleMsgId, agentId: AGENT, text: "Ping", stagedImagePaths: [],
    preSendSessionId: SESSION, preSendByteOffset: slices[0]?.startOffset ?? 0, createdAtMs: 1_500,
  });
  expect(enrichQueuedMessagesWithOutboundIds({ entries: state.queuedEntries, deliveryMatcher: matcherSingle, agentId: AGENT, sessionId: SESSION, nowMs: 2_000 }).map((q) => q.outboundMessageId)).toEqual([singleMsgId, undefined]);
});

it("truncates surrogate pairs UTF-16 safely in block-sanitizer and claude-reader-queue", () => {
  const emojiAtBoundary = `${"x".repeat(CONVERSATION_TEXT_PREVIEW_MAX_CHARS - 1)}\uD83D\uDE80tail`;
  const ctx: ParseLineContext = {
    sessionId: SESSION, byteOffset: 10, filePath: PATH, fullFilePath: null, homeDir: "/home/dev",
    registerOutput: () => OutputRefIdSchema.parse("out-utf16"),
  };
  const truncatedBlock = truncateConversationText(emojiAtBoundary, ctx);
  expect(truncatedBlock.preview.length).toBe(CONVERSATION_TEXT_PREVIEW_MAX_CHARS - 1);
  expect(truncatedBlock.preview.endsWith("x")).toBe(true);

  const queueEffects = createClaudeConversationReader().parseLine(
    JSON.stringify({ type: "queue-operation", operation: "enqueue", content: emojiAtBoundary }),
    ctx,
  );
  const firstEff = queueEffects[0];
  expect(firstEff?.kind === "queue_enqueue" && firstEff.isHuman ? firstEff.text.length : -1).toBe(
    CONVERSATION_TEXT_PREVIEW_MAX_CHARS - 1,
  );
});

it("deduplicates unrecognized record warnings across getConversation and ActiveConversationTail", async () => {
  let rawJsonl = serializeLines([
    { type: "user", timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "Hi" } },
    { type: "unknown_shared_kind", content: "HIDDEN" },
  ]);
  const warns: string[] = [];
  const logger: ServerLogger = { ...createNoopLogger(), warn: (ev) => { warns.push(ev); } };
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const listeners = new Set<AgentLifecycleListener>();
  const runtime = buildTargetRuntime();
  const herdrClient: HerdrClientPort = {
    start: vi.fn(), listMachines: vi.fn(), listTerminals: vi.fn(), readTerminalScreen: vi.fn(),
    putTerminalFile: vi.fn(), interruptTerminal: vi.fn(), execOnMachine: vi.fn(), isConnected: () => true, close: vi.fn(),
  };
  const boardService: BoardService = {
    start: vi.fn(), stop: vi.fn(), listAgents: vi.fn(), markAgentRead: vi.fn(),
    subscribeEvents: vi.fn(), listMachineStates: vi.fn(), pollMachinesOnce: vi.fn(), pruneExpiredCrashesOnce: vi.fn(),
    getAgentRuntime: (id) => (id === AGENT ? runtime : null), getTerminalRuntime: vi.fn(), notifyConversationUpdated: vi.fn(),
    onAgentLifecycleChange: (fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    readTerminalScreen: vi.fn(), watchTerminalScreen: vi.fn(),
  };
  const service = createConversationService({
    boardService, herdrClient, store, logger,
    sessionLocator: { locate: () => Promise.resolve({ kind: "located", session: { provider: "claude_code", sessionId: SESSION, filePath: PATH, fullFilePath: null, fileExists: true } }) },
    localFileReader: makeInMemorySliceReader(() => rawJsonl),
    remoteQueue: new PerMachineSerialQueue(), remoteExecTimeoutSeconds: 5,
  });
  const ac = new AbortController();
  const sub = service.subscribeConversation(AGENT, undefined, ac.signal);
  if (!sub.ok) throw new Error("expected stream");
  const iter = sub.stream[Symbol.asyncIterator]();
  try {
    await service.getConversation(OWNER, { agentId: AGENT });
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    rawJsonl += serializeLines([
      { type: "unknown_shared_kind", content: "HIDDEN_2" },
      { type: "assistant", timestamp: "2026-01-01T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "WARN_ONCE_DONE" }] } },
    ]);
    for (const fn of listeners) fn({ kind: "updated", agentId: AGENT, status: "working", turnSeq: 2 });
    for (let i = 0; i < 10; i += 1) {
      const next = await iter.next();
      if (next.done === true || (next.value.kind === "conversation_blocks_appended" && next.value.blocks.some((b) => b.kind === "assistant_reply"))) break;
    }
    expect(warns.filter((e) => e === "conversation_unrecognized_record")).toHaveLength(1);
  } finally {
    ac.abort();
    await iter.return();
    service.close();
    store.close();
  }
});
