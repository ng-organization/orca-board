import {
  AgentIdSchema,
  ConversationSessionIdSchema,
  LOCAL_MACHINE_CODE,
  OutboundMessageIdSchema,
  RemoteRepoProjectIdSchema,
  TerminalIdSchema,
  type AgentId,
  type AgentProvider,
  type ConversationEvent,
} from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import type { SessionLocateResult, SessionLocatorPort } from "../adapters/conversation-types.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { FileRangeResult, FileSliceReaderPort, FileStatResult } from "../adapters/local-file-slice-reader.ts";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import { PerMachineSerialQueue } from "../adapters/remote-file-slice-reader.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import type { AgentLifecycleListener, AgentRuntimeTarget, BoardService } from "./board-service.ts";
import { createConversationService } from "./conversation-service.ts";

const AGENT_1 = AgentIdSchema.parse("m1:t1");
const SESSION_ID = ConversationSessionIdSchema.parse("sess-609-diag");
const PROJECT_ID = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");
const SID = "00000000-0000-4000-8000-000000000000";
const FILE_PATH = "/tmp/fake/diag-session.jsonl";

interface WarnEntry {
  readonly event: string;
  readonly fields: Readonly<Record<string, unknown>> | undefined;
}

function createSpyLogger(): { readonly logger: ServerLogger; readonly warnCalls: WarnEntry[] } {
  const warnCalls: WarnEntry[] = [];
  const noop = createNoopLogger();
  const logger: ServerLogger = {
    ...noop,
    warn(event: string, fields?: Readonly<Record<string, unknown>>): void {
      warnCalls.push({ event, fields });
    },
  };
  return { logger, warnCalls };
}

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

function makeRuntime(agentId: AgentId, provider: AgentProvider): AgentRuntimeTarget {
  const terminal: HerdrTerminal = {
    address: "t1", name: "worker", parent: null, labels: {}, argv: [provider === "agy" ? "agy" : "claude"],
    state: "live", cwd: "/workspace/demo", created_ms: 1_700_000_000_000,
    title: "", turn: 1, reported: true, pid: 100, status: { state: "working" },
  };
  return {
    summary: {
      id: agentId, terminalId: TerminalIdSchema.parse(agentId), machineCode: LOCAL_MACHINE_CODE,
      machineLabel: "local", projectId: PROJECT_ID, name: "worker", parentTerminalId: null, roleLabel: null,
      groupLabel: null, provider, status: "working", waitingKind: null,
      statusSince: "2026-12-06T10:00:00.000Z", activity: null, turnSeq: 1,
    },
    project: { kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "demo" },
    terminal, hcAddress: "t1",
    machineInfo: { machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineLabel: "board-host", machineConnected: true },
  };
}

function makeHarness(params: {
  readonly provider: AgentProvider;
  readonly initialRecords: readonly Readonly<Record<string, unknown>>[];
}) {
  let currentNowMs = Date.parse("2026-12-06T10:00:00.000Z");
  const files = new Map<string, string>([
    [FILE_PATH, `${params.initialRecords.map((r) => JSON.stringify(r)).join("\n")}\n`],
  ]);
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const runtime = makeRuntime(AGENT_1, params.provider);
  const listeners = new Set<AgentLifecycleListener>();
  const { logger, warnCalls } = createSpyLogger();
  const locateRes: SessionLocateResult = {
    kind: "located",
    session: { provider: params.provider, sessionId: SESSION_ID, filePath: FILE_PATH, fullFilePath: null, fileExists: true },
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
    boardService, herdrClient, store, sessionLocator, logger,
    localFileReader: createMemoryFileReader(files), remoteQueue: new PerMachineSerialQueue(),
    remoteExecTimeoutSeconds: 5, homeDir: "/home/dev",
    now: () => new Date(currentNowMs),
  });
  const appendRecords = (records: readonly Readonly<Record<string, unknown>>[]): void => {
    const prev = files.get(FILE_PATH) ?? "";
    files.set(FILE_PATH, `${prev}${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
  };
  const emitUpdate = (turnSeq: number): void => {
    for (const fn of listeners) fn({ kind: "updated", agentId: AGENT_1, status: "working", turnSeq });
  };
  const advanceMs = (deltaMs: number): void => {
    currentNowMs += deltaMs;
  };
  return { service, store, warnCalls, appendRecords, emitUpdate, advanceMs };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
}

async function drainUntilAssistantMarker(
  iter: AsyncIterator<ConversationEvent, void, void>,
  marker: string,
): Promise<void> {
  for (let guard = 0; guard < 30; guard += 1) {
    const next = await iter.next();
    if (next.done === true) break;
    if (
      next.value.kind === "conversation_blocks_appended" &&
      next.value.blocks.some((b) => b.kind === "assistant_reply" && b.text === marker)
    ) {
      break;
    }
  }
}

function hasWarnMatching(
  warnCalls: readonly WarnEntry[],
  provider: AgentProvider,
  token: string,
): boolean {
  return warnCalls.some((entry) => {
    const fields = entry.fields;
    if (fields === undefined) return false;
    return (
      fields["agentId"] === AGENT_1 &&
      fields["provider"] === provider &&
      JSON.stringify(entry).includes(token)
    );
  });
}

it("[AC-5] warns on unrecognized Claude top-level type, attachment.type, and queue-operation.operation without leaking message text", async () => {
  const h = makeHarness({
    provider: "claude_code",
    initialRecords: [
      { type: "user", timestamp: "2026-01-01T00:00:01.000Z", sessionId: SID, message: { role: "user", content: "Init" } },
    ],
  });
  const ac = new AbortController();
  const sub = h.service.subscribeConversation(AGENT_1, undefined, ac.signal);
  if (!sub.ok) throw new Error("expected subscription");
  const iter = sub.stream[Symbol.asyncIterator]();
  try {
    await flushMicrotasks();
    h.appendRecords([
      { type: "mystery_top_record", sessionId: SID, content: "SECRET_TOP_BODY_123" },
      {
        type: "attachment", isSidechain: false, timestamp: "2026-01-01T00:00:02.000Z", sessionId: SID,
        attachment: { type: "mystery_attachment_kind", prompt: "SECRET_ATT_PROMPT_456" },
      },
      {
        type: "queue-operation", operation: "mystery_queue_op", timestamp: "2026-01-01T00:00:03.000Z",
        sessionId: SID, content: "SECRET_QUEUE_BODY_789",
      },
      { type: "assistant", timestamp: "2026-01-01T00:00:04.000Z", message: { role: "assistant", content: [{ type: "text", text: "CLAUDE_DIAG_DONE" }] } },
    ]);
    h.emitUpdate(2);
    await drainUntilAssistantMarker(iter, "CLAUDE_DIAG_DONE");

    expect(hasWarnMatching(h.warnCalls, "claude_code", "mystery_top_record")).toBe(true);
    expect(hasWarnMatching(h.warnCalls, "claude_code", "mystery_attachment_kind")).toBe(true);
    expect(hasWarnMatching(h.warnCalls, "claude_code", "mystery_queue_op")).toBe(true);

    const serialized = JSON.stringify(h.warnCalls);
    expect(serialized).not.toContain("SECRET_TOP_BODY_123");
    expect(serialized).not.toContain("SECRET_ATT_PROMPT_456");
    expect(serialized).not.toContain("SECRET_QUEUE_BODY_789");
  } finally {
    ac.abort();
    await iter.return();
    h.service.close();
    h.store.close();
  }
});

it("[AC-5] warns on unrecognized agy step.type without leaking message text", async () => {
  const h = makeHarness({
    provider: "agy",
    initialRecords: [
      { step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>Init agy</USER_REQUEST>" },
    ],
  });
  const ac = new AbortController();
  const sub = h.service.subscribeConversation(AGENT_1, undefined, ac.signal);
  if (!sub.ok) throw new Error("expected subscription");
  const iter = sub.stream[Symbol.asyncIterator]();
  try {
    await flushMicrotasks();
    h.appendRecords([
      { step_index: 1, type: "MYSTERY_AGY_STEP", content: "SECRET_AGY_BODY_999" },
      { step_index: 2, type: "PLANNER_RESPONSE", content: "AGY_DIAG_DONE" },
    ]);
    h.emitUpdate(2);
    await drainUntilAssistantMarker(iter, "AGY_DIAG_DONE");

    expect(hasWarnMatching(h.warnCalls, "agy", "MYSTERY_AGY_STEP")).toBe(true);
    expect(JSON.stringify(h.warnCalls)).not.toContain("SECRET_AGY_BODY_999");
  } finally {
    ac.abort();
    await iter.return();
    h.service.close();
    h.store.close();
  }
});

it("[AC-5] warns conversation_outbound_unmatched with observed unrecognized record types upon expiry without leaking text", async () => {
  const h = makeHarness({
    provider: "claude_code",
    initialRecords: [
      { type: "user", timestamp: "2026-12-06T09:59:00.000Z", sessionId: SID, message: { role: "user", content: "Init" } },
    ],
  });
  const ac = new AbortController();
  const sub = h.service.subscribeConversation(AGENT_1, undefined, ac.signal);
  if (!sub.ok) throw new Error("expected subscription");
  const iter = sub.stream[Symbol.asyncIterator]();
  try {
    await flushMicrotasks();
    const wm = await h.service.capturePreSendWatermark(AGENT_1);
    const msgId = OutboundMessageIdSchema.parse("msg:eeee3333ffff");
    h.service.trackOutboundMessage({
      agentId: AGENT_1, messageId: msgId, text: "SECRET_UNMATCHED_PROMPT_XYZ",
      stagedImagePaths: [], preSendSessionId: wm.sessionId, preSendByteOffset: wm.byteOffset,
    });
    await flushMicrotasks();

    h.appendRecords([
      { type: "future_queued_envelope", sessionId: SID, content: "SECRET_ENVELOPE_BODY" },
      {
        type: "attachment", isSidechain: false, timestamp: "2026-12-06T10:00:05.000Z", sessionId: SID,
        attachment: { type: "future_att_type", prompt: "SECRET_FUTURE_ATT" },
      },
      { type: "assistant", timestamp: "2026-12-06T10:00:06.000Z", message: { role: "assistant", content: [{ type: "text", text: "STEP_BEFORE_EXPIRE" }] } },
    ]);
    h.emitUpdate(2);
    await drainUntilAssistantMarker(iter, "STEP_BEFORE_EXPIRE");

    h.advanceMs(11 * 60_000);
    h.appendRecords([
      { type: "user", timestamp: "2026-12-06T10:11:00.000Z", sessionId: SID, message: { role: "user", content: "Unrelated later message" } },
      { type: "assistant", timestamp: "2026-12-06T10:11:01.000Z", message: { role: "assistant", content: [{ type: "text", text: "STEP_AFTER_EXPIRE" }] } },
    ]);
    h.emitUpdate(3);
    await drainUntilAssistantMarker(iter, "STEP_AFTER_EXPIRE");

    const unmatchedEntries = h.warnCalls.filter(
      (entry) => entry.event === "conversation_outbound_unmatched",
    );
    expect(unmatchedEntries.length).toBeGreaterThan(0);
    const unmatchedJson = JSON.stringify(unmatchedEntries);
    expect(unmatchedJson).toContain(AGENT_1);
    expect(unmatchedJson).toContain("future_queued_envelope");
    expect(unmatchedJson).toContain("future_att_type");

    const allWarnsJson = JSON.stringify(h.warnCalls);
    expect(allWarnsJson).not.toContain("SECRET_UNMATCHED_PROMPT_XYZ");
    expect(allWarnsJson).not.toContain("SECRET_ENVELOPE_BODY");
    expect(allWarnsJson).not.toContain("SECRET_FUTURE_ATT");
  } finally {
    ac.abort();
    await iter.return();
    h.service.close();
    h.store.close();
  }
});
