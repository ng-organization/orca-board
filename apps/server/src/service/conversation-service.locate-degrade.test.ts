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
  type Identity,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionLocateResult } from "../adapters/conversation-types.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { FileSliceReaderPort } from "../adapters/local-file-slice-reader.ts";
import { PerMachineSerialQueue } from "../adapters/remote-file-slice-reader.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import type { AgentLifecycleEvent, AgentLifecycleListener, AgentRuntimeTarget, BoardService } from "./board-service.ts";
import { createConversationService } from "./conversation-service.ts";

const AGENT_LOCAL = AgentIdSchema.parse("m1:t1");
const AGENT_REMOTE = AgentIdSchema.parse("m2:t1");
const REMOTE_MACHINE = MachineCodeSchema.parse("m2");
const PROJECT_ID = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");
const SESSION_ID = ConversationSessionIdSchema.parse("sess-1035-tail");
const OWNER: Identity = { kind: "owner" };
const NOW = new Date("2026-12-20T09:10:00.000Z");

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createWarnRecorder(): { readonly logger: ServerLogger; readonly warns: string[] } {
  const warns: string[] = [];
  const noop = (): void => undefined;
  const logger: ServerLogger = {
    operation: noop, usage: noop, debug: noop, info: noop, error: noop,
    warn: (event) => { warns.push(event); },
    registerRemoteMachines: noop, getDroppedCount: () => 0,
  };
  return { logger, warns };
}

function makeRuntime(remote: boolean): AgentRuntimeTarget {
  const agentId = remote ? AGENT_REMOTE : AGENT_LOCAL;
  const machineCode = remote ? REMOTE_MACHINE : LOCAL_MACHINE_CODE;
  const terminal: HerdrTerminal = {
    address: "t1", name: "worker", parent: null, labels: {}, argv: ["claude"], state: "live", cwd: "/workspace/demo",
    created_ms: 1_700_000_000_000, title: "", turn: 1, reported: true, pid: 1000, status: { state: "idle" },
    foreground: { name: "claude", pid: 1001, argv: ["claude"], cwd: "/workspace/demo" },
  };
  return {
    summary: {
      id: agentId, terminalId: TerminalIdSchema.parse(agentId), machineCode, machineLabel: remote ? "box-b" : "local",
      projectId: PROJECT_ID, name: "worker", parentTerminalId: null, roleLabel: null, groupLabel: null,
      provider: "claude_code", status: "idle", waitingKind: null, statusSince: NOW.toISOString(), activity: null, turnSeq: 1,
    },
    project: { kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "demo" },
    terminal, hcAddress: "t1",
    machineInfo: { machineCode, hcMachineName: remote ? "box-b" : null, machineConnected: true },
  };
}

function makeHarness(params: {
  readonly remote?: boolean;
  readonly locate: () => Promise<SessionLocateResult>;
  readonly execOnMachine?: HerdrClientPort["execOnMachine"];
  readonly localFileReader?: FileSliceReaderPort;
}) {
  const runtime = makeRuntime(params.remote === true);
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const { logger, warns } = createWarnRecorder();
  const listeners = new Set<AgentLifecycleListener>();
  const herdrClient: HerdrClientPort = {
    start: vi.fn(), listMachines: vi.fn(), listTerminals: vi.fn(),
    execOnMachine: params.execOnMachine ?? vi.fn(), isConnected: () => true, close: vi.fn(),
  };
  const boardService: BoardService = {
    start: vi.fn(), stop: vi.fn(), listAgents: vi.fn(), markAgentRead: vi.fn(), subscribeEvents: vi.fn(),
    listMachineStates: vi.fn(), pollMachinesOnce: vi.fn(), pruneExpiredCrashesOnce: vi.fn(),
    getAgentRuntime: (id) => (id === runtime.summary.id ? runtime : null), getTerminalRuntime: vi.fn(),
    notifyConversationUpdated: vi.fn(),
    onAgentLifecycleChange: (fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    readTerminalScreen: vi.fn(), watchTerminalScreen: vi.fn(),
  };
  const service = createConversationService({
    boardService, herdrClient, store, sessionLocator: { locate: params.locate }, logger,
    remoteQueue: new PerMachineSerialQueue(), remoteExecTimeoutSeconds: 5, now: () => NOW,
    ...(params.localFileReader !== undefined ? { localFileReader: params.localFileReader } : {}),
  });
  return {
    service, store, warns, runtime,
    emitLifecycle: (ev: AgentLifecycleEvent) => { for (const fn of listeners) fn(ev); },
  };
}

it("ActiveConversationTail keeps current session and streams appended lines when relocate returns temporarily_unavailable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orca-1035-tail-"));
  tempDirs.push(dir);
  const file = join(dir, `${SESSION_ID}.jsonl`);
  writeFileSync(
    file,
    `${JSON.stringify({ type: "user", timestamp: NOW.toISOString(), message: { content: "initial" } })}\n`,
    "utf8",
  );
  let locateResult: SessionLocateResult = {
    kind: "located",
    session: { provider: "claude_code", sessionId: SESSION_ID, filePath: file, fullFilePath: null, fileExists: true },
  };
  const h = makeHarness({ locate: () => Promise.resolve(locateResult) });
  const ac = new AbortController();
  try {
    const sub = h.service.subscribeConversation(AGENT_LOCAL, undefined, ac.signal);
    expect(sub.ok).toBe(true);
    if (!sub.ok) return;
    const iter = sub.stream[Symbol.asyncIterator]();

    await vi.waitFor(() => {
      expect(h.service.getCurrentSessionId?.(AGENT_LOCAL)).toBe(SESSION_ID);
    });

    locateResult = { kind: "temporarily_unavailable", scope: "local", reason: "list_processes_killed_SIGTERM" };
    appendFileSync(
      file,
      `${JSON.stringify({ type: "assistant", timestamp: NOW.toISOString(), message: { content: [{ type: "text", text: "still streaming under degrade" }] } })}\n`,
      "utf8",
    );
    h.emitLifecycle({ kind: "updated", agentId: AGENT_LOCAL, status: "idle", turnSeq: 2 });

    const next = await iter.next();
    expect(next.done).toBe(false);
    expect(next.value?.kind).toBe("conversation_blocks_appended");
    expect(h.service.getCurrentSessionId?.(AGENT_LOCAL)).toBe(SESSION_ID);
    expect(h.warns).toContain("conversation_tail_locate_degraded");
  } finally {
    ac.abort();
    h.service.close();
    h.store.close();
  }
});

it("listSessions returns persisted sessions without throwing when locate returns temporarily_unavailable", async () => {
  const h = makeHarness({
    locate: () => Promise.resolve({ kind: "temporarily_unavailable", scope: "local", reason: "list_processes_killed_SIGTERM" }),
  });
  try {
    h.store.upsertConversationSession({
      agentId: AGENT_LOCAL, sessionId: SESSION_ID, provider: "claude_code",
      filePath: "/virtual/sess.jsonl", fullFilePath: null, nowIso: NOW.toISOString(), markCurrent: true,
    });
    const res = await h.service.listSessions(OWNER, AGENT_LOCAL);
    expect(res).toMatchObject({ ok: true, output: { currentSessionId: SESSION_ID } });
    expect(res.ok ? res.output.sessions : []).toHaveLength(1);
    expect(h.warns).toContain("conversation_list_sessions_locate_degraded");
  } finally {
    h.service.close();
    h.store.close();
  }
});

it("ActiveConversationTail does not replay historical messages from byte 0 after initial locate temporarily_unavailable recovers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orca-1035-init-degrade-"));
  tempDirs.push(dir);
  const file = join(dir, `${SESSION_ID}.jsonl`);
  writeFileSync(
    file,
    `${JSON.stringify({ type: "user", timestamp: NOW.toISOString(), message: { content: "old history question" } })}\n${JSON.stringify({ type: "assistant", timestamp: NOW.toISOString(), message: { content: [{ type: "text", text: "OLD_HISTORY_SHOULD_NOT_REPLAY" }] } })}\n`,
    "utf8",
  );
  let locateResult: SessionLocateResult = {
    kind: "temporarily_unavailable",
    scope: "local",
    reason: "list_processes_killed_SIGTERM",
  };
  let locateCalls = 0;
  const h = makeHarness({
    locate: () => {
      locateCalls += 1;
      return Promise.resolve(locateResult);
    },
  });
  const ac = new AbortController();
  try {
    const sub = h.service.subscribeConversation(AGENT_LOCAL, undefined, ac.signal);
    expect(sub.ok).toBe(true);
    if (!sub.ok) return;
    const iter = sub.stream[Symbol.asyncIterator]();

    await vi.waitFor(() => {
      expect(locateCalls).toBeGreaterThanOrEqual(1);
      expect(h.warns).toContain("conversation_tail_locate_degraded");
    });

    locateResult = {
      kind: "located",
      session: { provider: "claude_code", sessionId: SESSION_ID, filePath: file, fullFilePath: null, fileExists: true },
    };
    h.emitLifecycle({ kind: "updated", agentId: AGENT_LOCAL, status: "idle", turnSeq: 2 });

    await vi.waitFor(() => {
      expect(h.service.getCurrentSessionId?.(AGENT_LOCAL)).toBe(SESSION_ID);
    });

    appendFileSync(
      file,
      `${JSON.stringify({ type: "assistant", timestamp: NOW.toISOString(), message: { content: [{ type: "text", text: "FRESH_LIVE_REPLY_AFTER_RECOVERY" }] } })}\n`,
      "utf8",
    );
    h.emitLifecycle({ kind: "updated", agentId: AGENT_LOCAL, status: "idle", turnSeq: 3 });

    const next = await iter.next();
    expect(next.done).toBe(false);
    expect(next.value?.kind).toBe("conversation_blocks_appended");
    const rendered = JSON.stringify(next.value);
    expect(rendered).toContain("FRESH_LIVE_REPLY_AFTER_RECOVERY");
    expect(rendered).not.toContain("OLD_HISTORY_SHOULD_NOT_REPLAY");
  } finally {
    ac.abort();
    h.service.close();
    h.store.close();
  }
});

it("getConversation maps remote file read timeout to MACHINE_BUSY_TIMEOUT instead of MACHINE_UNREACHABLE", async () => {
  const execOnMachine = vi.fn<HerdrClientPort["execOnMachine"]>()
    .mockResolvedValueOnce(fakeHcExecResult({ timedOut: true, code: null }));
  const h = makeHarness({
    remote: true,
    locate: () => Promise.resolve({
      kind: "located",
      session: { provider: "claude_code", sessionId: SESSION_ID, filePath: "/remote/sess.jsonl", fullFilePath: null, fileExists: true },
    }),
    execOnMachine,
  });
  try {
    const res = await h.service.getConversation(OWNER, { agentId: AGENT_REMOTE });
    expect(res).toEqual({ ok: false, code: "MACHINE_BUSY_TIMEOUT", machineCode: REMOTE_MACHINE });
  } finally {
    h.service.close();
    h.store.close();
  }
});

it("capturePreSendWatermark degrades to locateUnavailable and logs warn when local statFile throws IO error", async () => {
  const localFileReader: FileSliceReaderPort = {
    statFile: () => Promise.reject(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })),
    readRange: vi.fn(),
    readTail: vi.fn(),
  };
  const h = makeHarness({
    locate: () => Promise.resolve({
      kind: "located",
      session: { provider: "claude_code", sessionId: SESSION_ID, filePath: "/protected/sess.jsonl", fullFilePath: null, fileExists: true },
    }),
    localFileReader,
  });
  try {
    const wm = await h.service.capturePreSendWatermark(AGENT_LOCAL);
    expect(wm).toEqual({
      sessionId: SESSION_ID, byteOffset: null, liveSessionVanished: false, remoteForegroundDead: false, locateUnavailable: true,
    });
    expect(h.warns).toContain("conversation_presend_stat_degraded");
  } finally {
    h.service.close();
    h.store.close();
  }
});
