import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentIdSchema,
  ConversationSessionIdSchema,
  LOCAL_MACHINE_CODE,
  OutboundMessageIdSchema,
  OutputRefIdSchema,
  RemoteRepoProjectIdSchema,
  TerminalIdSchema,
  type AgentId,
  type AgentProvider,
  type ConversationEvent,
  type Identity,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import type { LocatedSession, SessionLocateResult, SessionLocatorPort } from "../adapters/conversation-types.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { PerMachineSerialQueue } from "../adapters/remote-file-slice-reader.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import type {
  AgentLifecycleEvent,
  AgentLifecycleListener,
  AgentRuntimeTarget,
  BoardService,
} from "./board-service.ts";
import { createConversationService } from "./conversation-service.ts";
import { createCursorSigner } from "./cursor-signer.ts";

const createdDirs: string[] = [];
const AGENT_1 = AgentIdSchema.parse("m1:t1");
const AGENT_2 = AgentIdSchema.parse("m1:t2");
const PROJECT_ID = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");
const OWNER: Identity = { kind: "owner" };
const ROLE_OTHER: Identity = {
  kind: "role",
  role: "liaison",
  machineCode: LOCAL_MACHINE_CODE,
  projectId: PROJECT_ID,
  workGroupId: null,
  issueNumber: null,
};

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

function makeRuntime(params: {
  readonly agentId?: AgentId;
  readonly provider?: AgentProvider;
  readonly status?: Exclude<AgentRuntimeTarget["summary"]["status"], "waiting">;
  readonly state?: "live" | "finished";
}): AgentRuntimeTarget {
  const agentId = params.agentId ?? AGENT_1;
  const terminal: HerdrTerminal = {
    address: agentId.split(":")[1] ?? "t1", name: "worker", parent: null, labels: {}, argv: ["claude"],
    state: params.state ?? "live", cwd: "/workspace/demo", created_ms: 1700000000000,
    title: "", turn: 1, reported: true, pid: 100, status: { state: "idle" },
  };
  return {
    summary: {
      id: agentId, terminalId: TerminalIdSchema.parse(agentId), machineCode: LOCAL_MACHINE_CODE,
      machineLabel: "local", projectId: PROJECT_ID, name: "worker", parentTerminalId: null, roleLabel: null, groupLabel: null,
      provider: params.provider ?? "claude_code", status: params.status ?? "idle",
      waitingKind: null, statusSince: "2026-12-06T10:00:00.000Z", activity: null, turnSeq: 1,
    },
    project: { kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "demo" },
    terminal, hcAddress: "t1",
    machineInfo: {
      machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineLabel: "board-host", machineConnected: true,
    },
  };
}

function makeHarness(params: {
  readonly runtime?: AgentRuntimeTarget | null;
  readonly locateResult?: () => SessionLocateResult;
  readonly store?: ReturnType<typeof createSqliteStore>;
}) {
  const store = params.store ?? createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const runtime = params.runtime === undefined ? makeRuntime({}) : params.runtime;
  const listeners = new Set<AgentLifecycleListener>();
  const locateSpy = vi.fn((): Promise<SessionLocateResult> => Promise.resolve(params.locateResult?.() ?? { kind: "empty" }));
  const sessionLocator: SessionLocatorPort = { locate: locateSpy };
  const herdrClient: HerdrClientPort = {
    start: vi.fn(), listMachines: vi.fn(), listTerminals: vi.fn(), readTerminalScreen: vi.fn(),
    putTerminalFile: vi.fn(), interruptTerminal: vi.fn(),
    execOnMachine: vi.fn(), isConnected: () => true, close: vi.fn(),
  };
  const boardService: BoardService = {
    start: vi.fn(), stop: vi.fn(), listAgents: vi.fn(), markAgentRead: vi.fn(),
    subscribeEvents: vi.fn(), listMachineStates: vi.fn(), pollMachinesOnce: vi.fn(),
    pruneExpiredCrashesOnce: vi.fn(), getAgentRuntime: (id) => (runtime !== null && runtime.summary.id === id ? runtime : null),
    getTerminalRuntime: vi.fn(), notifyConversationUpdated: vi.fn(),
    onAgentLifecycleChange: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    readTerminalScreen: vi.fn(), watchTerminalScreen: vi.fn(),
  };
  const service = createConversationService({
    boardService, herdrClient, store, sessionLocator, logger: createNoopLogger(),
    remoteQueue: new PerMachineSerialQueue(), remoteExecTimeoutSeconds: 5,
    homeDir: "/home/dev", now: () => new Date("2026-12-06T10:10:00.000Z"),
  });
  return {
    service, store, locateSpy,
    emitLifecycle: (ev: AgentLifecycleEvent) => { for (const fn of listeners) fn(ev); },
  };
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

it("cursor-signer binds cursors to (scope, agentId, sessionId, outputId) with zero host paths", () => {
  const signer = createCursorSigner();
  const s1 = ConversationSessionIdSchema.parse("sess-1");
  const s2 = ConversationSessionIdSchema.parse("sess-2");
  const out1 = OutputRefIdSchema.parse("out-1");
  const binding = { scope: "conversation" as const, agentId: AGENT_1, sessionId: s1 };
  const cur = signer.sign(binding, 4096);
  expect(cur).not.toContain("/home");
  expect(signer.verify(cur, binding)).toEqual({ ok: true, offsetBytes: 4096 });
  expect(signer.verify(`${cur}x`, binding)).toEqual({ ok: false });
  expect(signer.verify(cur, { ...binding, agentId: AGENT_2 })).toEqual({ ok: false });
  expect(signer.verify(cur, { ...binding, sessionId: s2 })).toEqual({ ok: false });
  expect(signer.verify(cur, { scope: "output", agentId: AGENT_1, sessionId: s1, outputId: out1 })).toEqual({
    ok: false,
  });
});

it("returns empty mode (never terminal_fallback) before first message, distinguishes missing Claude registration, and enforces self_only RBAC", async () => {
  const { service, store } = makeHarness({
    locateResult: () => ({
      kind: "located",
      session: {
        provider: "claude_code",
        sessionId: ConversationSessionIdSchema.parse("sess-new"),
        filePath: "/tmp/nonexistent/sess-new.jsonl",
        fullFilePath: null,
        fileExists: false,
      },
    }),
  });
  const ok = await service.getConversation(OWNER, { agentId: AGENT_1 });
  expect(ok).toMatchObject({ ok: true, output: { mode: "empty", blocks: [] } });
  if (!ok.ok || ok.output.mode !== "empty") throw new Error("Expected empty conversation output");
  expect(ok.output.emptyReason).toBeUndefined();
  expect(await service.getConversation(ROLE_OTHER, { agentId: AGENT_1 })).toEqual({
    ok: false,
    code: "FORBIDDEN",
    identity: "role",
    procedure: "conversations.get",
  });
  service.close();
  store.close();

  const missingReg = makeHarness({
    locateResult: () => ({ kind: "empty", foregroundAlive: true }),
  });
  const missingRes = await missingReg.service.getConversation(OWNER, { agentId: AGENT_1 });
  expect(missingRes).toMatchObject({
    ok: true,
    output: { mode: "empty", emptyReason: "session_not_found", blocks: [] },
  });
  missingReg.service.close();
  missingReg.store.close();
});

it("falls back to terminal screen for unsupported provider and >=5 consecutive unreadable lines", async () => {
  const unsupported = makeHarness({
    runtime: makeRuntime({ provider: "codex" }),
    locateResult: () => ({ kind: "unsupported" }),
  });
  expect(await unsupported.service.getConversation(OWNER, { agentId: AGENT_1 })).toMatchObject({
    ok: true,
    output: { mode: "terminal_fallback", fallbackReason: "unsupported_provider", terminalId: "m1:t1" },
  });
  unsupported.service.close();
  unsupported.store.close();

  const file = join(makeTempDir("orca-bad-"), "bad.jsonl");
  writeFileSync(file, "not-json\nnot-json\nnot-json\nnot-json\nnot-json\n", "utf8");
  const unreadable = makeHarness({
    locateResult: () => ({
      kind: "located",
      session: {
        provider: "claude_code",
        sessionId: ConversationSessionIdSchema.parse("sess-bad"),
        filePath: file,
        fullFilePath: null,
        fileExists: true,
      },
    }),
  });
  expect(await unreadable.service.getConversation(OWNER, { agentId: AGENT_1 })).toMatchObject({
    ok: true,
    output: { mode: "terminal_fallback", fallbackReason: "unreadable_format", terminalId: "m1:t1" },
  });
  unreadable.service.close();
  unreadable.store.close();
});

it("pages backward via beforeCursor, persists sessions across restart, and loads full agy output", async () => {
  const dir = makeTempDir("orca-page-");
  const file = join(dir, "transcript.jsonl");
  const fullFile = join(dir, "transcript_full.jsonl");
  const sid = ConversationSessionIdSchema.parse("sess-agy-1");
  const lines: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    lines.push(JSON.stringify({ step_index: i * 2, type: "USER_INPUT", content: `prompt ${String(i)} ${"a".repeat(250)}` }));
    lines.push(JSON.stringify({ step_index: i * 2 + 1, type: "PLANNER_RESPONSE", content: `reply ${String(i)}`, truncated_fields: i === 5 ? ["content"] : [] }));
  }
  writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
  writeFileSync(fullFile, `${JSON.stringify({ step_index: 11, type: "PLANNER_RESPONSE", content: "FULL_FINAL_REPLY_BODY" })}\n`, "utf8");

  const sharedStore = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const h = makeHarness({
    store: sharedStore,
    runtime: makeRuntime({ provider: "agy" }),
    locateResult: () => ({ kind: "located", session: { provider: "agy", sessionId: sid, filePath: file, fullFilePath: fullFile, fileExists: true } }),
  });

  const page1 = await h.service.getConversation(OWNER, { agentId: AGENT_1, limit: 4 });
  if (!page1.ok || page1.output.mode !== "conversation") throw new Error("expected conversation");
  expect(page1.output.olderCursor).not.toBeNull();
  const lastBlock = page1.output.blocks[page1.output.blocks.length - 1];
  const outputId = lastBlock?.kind === "assistant_reply" ? lastBlock.outputId : null;
  if (outputId === null) throw new Error("expected outputId");

  const outRes = await h.service.getOutput(OWNER, { agentId: AGENT_1, outputId, maxBytes: 8 });
  expect(outRes).toMatchObject({ ok: true, output: { content: "FULL_FIN", hasMore: true } });
  expect(await h.service.getOutput(OWNER, { agentId: AGENT_2, outputId })).toEqual({
    ok: false,
    code: "AGENT_NOT_FOUND",
    agentId: AGENT_2,
  });

  const page2 = await h.service.getConversation(OWNER, {
    agentId: AGENT_1,
    beforeCursor: page1.output.olderCursor ?? undefined,
    limit: 4,
  });
  expect(page2.ok).toBe(true);

  h.service.close();
  const h2 = makeHarness({ store: sharedStore, runtime: makeRuntime({ provider: "agy", state: "finished", status: "error" }) });
  const sessions = await h2.service.listSessions(OWNER, AGENT_1);
  expect(sessions).toMatchObject({ ok: true, output: { sessions: [{ sessionId: sid }] } });
  h2.service.close();
  sharedStore.close();
});

it("tails on demand only while subscribed, confirms delivery read, detects rotation and session switch", async () => {
  const dir = makeTempDir("orca-tail-");
  const f1 = join(dir, "s1.jsonl");
  const f2 = join(dir, "s2.jsonl");
  writeFileSync(f1, `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "old msg" })}\n`, "utf8");
  let activeSession: LocatedSession = {
    provider: "agy",
    sessionId: ConversationSessionIdSchema.parse("s1"),
    filePath: f1,
    fullFilePath: null,
    fileExists: true,
  };
  const h = makeHarness({
    runtime: makeRuntime({ provider: "agy" }),
    locateResult: () => ({ kind: "located", session: activeSession }),
  });
  expect(h.locateSpy).not.toHaveBeenCalled();

  const wm = await h.service.capturePreSendWatermark(AGENT_1);
  const msgId = OutboundMessageIdSchema.parse("msg:12345678");
  h.service.trackOutboundMessage({
    agentId: AGENT_1,
    messageId: msgId,
    text: "fix tests",
    stagedImagePaths: ["/tmp/img1.png"],
    preSendSessionId: wm.sessionId,
    preSendByteOffset: wm.byteOffset,
  });

  const ac = new AbortController();
  const sub = h.service.subscribeConversation(AGENT_1, undefined, ac.signal);
  if (!sub.ok) throw new Error("expected subscription");
  const iter = sub.stream[Symbol.asyncIterator]();

  appendFileSync(
    f1,
    `${JSON.stringify({ step_index: 1, type: "USER_INPUT", content: "<USER_REQUEST>fix tests\n/tmp/img1.png</USER_REQUEST>" })}\n`,
    "utf8",
  );
  h.emitLifecycle({ kind: "updated", agentId: AGENT_1, status: "working", turnSeq: 2 });

  const seen: ConversationEvent[] = [];
  for (let i = 0; i < 2; i += 1) {
    const next = await iter.next();
    if (next.done !== true) seen.push(next.value);
  }
  expect(seen.map((e) => e.kind)).toEqual(["conversation_blocks_appended", "conversation_delivery_updated"]);
  expect(seen[1]).toMatchObject({ kind: "conversation_delivery_updated", messageId: msgId, deliveryState: "read" });

  writeFileSync(f1, `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "rotated" })}\n`, "utf8");
  h.emitLifecycle({ kind: "updated", agentId: AGENT_1, status: "idle", turnSeq: 3 });
  const rotEv = await iter.next();
  expect(rotEv).toMatchObject({ done: false, value: { kind: "conversation_reset", reason: "file_rotated" } });

  appendFileSync(f2, `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "after clear" })}\n`, "utf8");
  activeSession = { provider: "agy", sessionId: ConversationSessionIdSchema.parse("s2"), filePath: f2, fullFilePath: null, fileExists: true };
  h.emitLifecycle({ kind: "updated", agentId: AGENT_1, status: "idle", turnSeq: 4 });
  const swEv = await iter.next();
  expect(swEv).toMatchObject({ done: false, value: { kind: "conversation_session_switched", sessionId: "s2" } });

  ac.abort();
  await iter.return();
  h.service.close();
  h.store.close();
});
