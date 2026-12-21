// #1036 验收测试夹具（看板一侧）：把真的 createSessionLocator、createConversationService、createOwnerSendService、
// createHttpApp 接起来（进程内 app.request，不开端口），只把本机进程探测器、对话文件读取器（见 session-locate-cache-host-test-fixture.ts）、
// herdr-core 客户端、发话通道和看板状态换成假的。
// - 看板状态可改：setStatus 改 AI 状态并像真看板一样发一次 updated 生命周期事件（真看板只在状态、状态起始时间、轮次等变化时才发）。
// - open() 像看板打开对话那样同时开实时跟读（GET /api/agents/:id/conversation/events，SSE）和读首屏（GET .../conversation）。
// - 时间用 vitest 假时钟推进（advance），实现里的定时轮询跟着走，不真等；用本夹具的测试要先 vi.useFakeTimers()。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentIdSchema, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, LOCAL_MACHINE_CODE, RemoteRepoProjectIdSchema, TerminalIdSchema, parseJson,
  type AgentId, type AgentProvider, type SendableAgentStatus,
} from "@orca-board/contract";
import type { Hono } from "hono";
import { vi, type Mock } from "vitest";
import { z } from "zod";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { PerMachineSerialQueue } from "../adapters/remote-file-slice-reader.ts";
import { createSessionLocator } from "../adapters/session-locator.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAuthService } from "../service/auth-service.ts";
import type { AgentLifecycleListener, AgentRuntimeTarget, BoardService } from "../service/board-service.ts";
import { createConversationService } from "../service/conversation-service.ts";
import { createOwnerSendService } from "../service/owner-send-service.ts";
import { StagedImageStore } from "../service/staged-image-store.ts";
import { createHttpApp } from "../api/http-app.ts";
import type { FakeHost, ProbeCounts } from "./session-locate-cache-host-test-fixture.ts";

const CACHE_AGENT: AgentId = AgentIdSchema.parse("m1:t1");
const PROJECT = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");

export type IdleOrWorking = Extract<SendableAgentStatus, "idle" | "working">;

interface TerminalSpec {
  readonly provider: Extract<AgentProvider, "agy" | "claude_code">;
  readonly rootPid: number;
  readonly foreground: { readonly pid: number; readonly name: string; readonly argv: readonly string[] };
  readonly cwd: string;
}

export interface HarnessSpec {
  readonly host: FakeHost;
  readonly rootDir: string;
  readonly claudeHomeDir: string;
  readonly terminal: TerminalSpec;
}

export interface HttpReply { readonly status: number; readonly text: string }

/** 实时跟读收到的一帧：只取断言要用的字段，其余原样留着。 */
const StreamFrameSchema = z.looseObject({
  kind: z.string(),
  sessionId: z.string().nullable().optional(),
  previousSessionId: z.string().nullable().optional(),
  divider: z.looseObject({ kind: z.string(), sessionId: z.string() }).optional(),
});
export type StreamFrame = z.infer<typeof StreamFrameSchema>;

export interface CacheHarness {
  readonly host: FakeHost;
  readonly sendToTerminal: Mock<HerdrDispatchPort["sendToTerminal"]>;
  /** 像看板打开对话：同时开实时跟读和读首屏，返回读首屏的结果。 */
  open(): Promise<HttpReply>;
  getConversation(): Promise<HttpReply>;
  /** 按看板上当前状态发一句话。 */
  postMessage(text: string): Promise<HttpReply>;
  /** AI 状态变一次：改看板上的状态并发一次 updated 生命周期事件。 */
  setStatus(status: IdleOrWorking): void;
  advance(ms: number): Promise<void>;
  counts(): ProbeCounts;
  streamFrames(): readonly StreamFrame[];
  streamText(): string;
  close(): Promise<void>;
}

interface MutableBoardState { status: IdleOrWorking; statusSince: string; turnSeq: number }

function buildRuntime(spec: TerminalSpec, state: MutableBoardState): AgentRuntimeTarget {
  const terminal: HerdrTerminal = {
    address: "t1", name: "worker", parent: null, labels: {}, argv: [...spec.foreground.argv], state: "live", cwd: spec.cwd,
    created_ms: 1_766_000_000_000, title: "", turn: state.turnSeq, reported: true, pid: spec.rootPid,
    status: { state: state.status },
    foreground: { name: spec.foreground.name, pid: spec.foreground.pid, argv: [...spec.foreground.argv], cwd: spec.cwd },
  };
  return {
    summary: {
      id: CACHE_AGENT, terminalId: TerminalIdSchema.parse(CACHE_AGENT), machineCode: LOCAL_MACHINE_CODE, machineLabel: "local",
      projectId: PROJECT, name: "worker", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: spec.provider,
      status: state.status, waitingKind: null, statusSince: state.statusSince, activity: null, turnSeq: state.turnSeq,
    },
    project: { kind: "remote_repo", id: PROJECT, machineCode: null, name: "demo" },
    terminal, hcAddress: "t1",
    machineInfo: { machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineConnected: true },
  };
}

function createBoard(getRuntime: () => AgentRuntimeTarget, listeners: Set<AgentLifecycleListener>): BoardService {
  const unused = (): never => { throw new Error("board call not used by #1036 cache tests"); };
  return {
    start: unused, stop: unused, listAgents: unused, markAgentRead: unused, subscribeEvents: unused, listMachineStates: unused,
    pollMachinesOnce: unused, pruneExpiredCrashesOnce: unused, getTerminalRuntime: unused, readTerminalScreen: unused, watchTerminalScreen: unused,
    getAgentRuntime: (id) => (id === CACHE_AGENT ? getRuntime() : null),
    notifyConversationUpdated: () => undefined,
    onAgentLifecycleChange: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}

/** 把 SSE 文本里每个 data: 行解析成一帧；解析不了的行跳过。 */
function parseStreamFrames(sseText: string): readonly StreamFrame[] {
  const frames: StreamFrame[] = [];
  for (const line of sseText.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const parsed = StreamFrameSchema.safeParse(parseJson(line.slice(5).trim(), z.unknown()));
    if (parsed.success) frames.push(parsed.data);
  }
  return frames;
}

export function createTempRoot(): string {
  return mkdtempSync(join(tmpdir(), "orca-1036-cache-"));
}

interface WiredServices {
  readonly app: Hono;
  readonly sendToTerminal: Mock<HerdrDispatchPort["sendToTerminal"]>;
  readonly token: string;
  readonly closeAll: () => void;
}

function wireServices(spec: HarnessSpec, boardService: BoardService): WiredServices {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createNoopLogger();
  const remoteQueue = new PerMachineSerialQueue();
  const notUsed = (): never => { throw new Error("herdr-core call not used by #1036 cache tests"); };
  const herdrClient: HerdrClientPort = { start: notUsed, listTerminals: notUsed, listMachines: notUsed, execOnMachine: notUsed, isConnected: () => true, close: () => Promise.resolve() };
  const sendToTerminal: Mock<HerdrDispatchPort["sendToTerminal"]> = vi.fn(() => Promise.resolve({ started: true, status: "working", turn: 2 }));
  const sessionLocator = createSessionLocator({
    herdrClient, remoteQueue, remoteExecTimeoutSeconds: 5, claudeHomeDir: spec.claudeHomeDir, localProbe: spec.host.createProbe(),
  });
  const conversationService = createConversationService({
    boardService, herdrClient, store, sessionLocator, logger, remoteQueue, remoteExecTimeoutSeconds: 5,
    localFileReader: spec.host.createFileReader(), homeDir: spec.rootDir, now: () => new Date(),
  });
  const stagedImages = new StagedImageStore({ herdrClient, logger, cleanupIntervalMs: 0 });
  // 发话前查进程活不活的替身经展开传入：实现若不再要这个选项，夹具照样能编译。
  const processInspectors = {
    inspectLocalProcess: (pid: number) => spec.host.inspectProcess(pid),
    inspectRemoteProcess: () => Promise.reject(new Error("remote process check not used by #1036 cache tests")),
  };
  const ownerSendService = createOwnerSendService({
    boardService, conversationService, stagedImages, herdrClient, herdrDispatch: { sendToTerminal, runTerminal: notUsed },
    logger, remoteQueue, remoteExecTimeoutSeconds: 5, now: () => new Date(), ...processInspectors,
  });
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  const app = createHttpApp({ authService, boardService, logger, sseHeartbeatSeconds: 20, conversationService, ownerSendService });
  return {
    app, sendToTerminal, token: authService.ensureOwnerToken(),
    closeAll: () => { conversationService.close(); stagedImages.close(); store.close(); },
  };
}

interface StreamClient { start(): void; text(): string; stop(): Promise<void> }

/** 实时跟读的客户端：在后台一直读 SSE 响应体，把收到的文本攒起来。 */
function createStreamClient(request: (signal: AbortSignal) => Promise<Response>): StreamClient {
  const abort = new AbortController();
  let collected = "";
  let pump: Promise<void> = Promise.resolve();
  const readAll = async (): Promise<void> => {
    const reader = (await request(abort.signal)).body?.getReader();
    if (reader === undefined) return;
    const decoder = new TextDecoder();
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return;
      if (chunk.value instanceof Uint8Array) collected += decoder.decode(chunk.value, { stream: true });
    }
  };
  return {
    start: () => { pump = readAll(); },
    text: () => collected,
    stop: async () => {
      abort.abort();
      await vi.advanceTimersByTimeAsync(10);
      await pump.catch((err: unknown) => { if (!abort.signal.aborted) throw err; });
    },
  };
}

export function createCacheHarness(spec: HarnessSpec): CacheHarness {
  const state: MutableBoardState = { status: "idle", statusSince: new Date().toISOString(), turnSeq: 1 };
  const listeners = new Set<AgentLifecycleListener>();
  const wired = wireServices(spec, createBoard(() => buildRuntime(spec.terminal, state), listeners));
  const headers = { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${wired.token}` };
  const base = `http://127.0.0.1:47821/api/agents/${encodeURIComponent(CACHE_AGENT)}`;
  const stream = createStreamClient((signal) => Promise.resolve(wired.app.request(`${base}/conversation/events`, { method: "GET", headers, signal })));
  const reply = async (res: Response | Promise<Response>): Promise<HttpReply> => { const r = await res; return { status: r.status, text: await r.text() }; };
  const getConversation = (): Promise<HttpReply> => reply(wired.app.request(`${base}/conversation?limit=50`, { method: "GET", headers }));
  return {
    host: spec.host,
    sendToTerminal: wired.sendToTerminal,
    open: () => { stream.start(); return getConversation(); },
    getConversation,
    postMessage: (text) => reply(wired.app.request(`${base}/messages`, {
      method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ expectedStatus: state.status, text }),
    })),
    setStatus: (status) => {
      state.status = status;
      state.statusSince = new Date().toISOString();
      for (const listener of listeners) listener({ kind: "updated", agentId: CACHE_AGENT, status, statusSince: state.statusSince, turnSeq: state.turnSeq });
    },
    advance: async (ms) => { await vi.advanceTimersByTimeAsync(ms); },
    counts: () => spec.host.counts(),
    streamFrames: () => parseStreamFrames(stream.text()),
    streamText: () => stream.text(),
    close: async () => {
      await stream.stop();
      wired.closeAll();
      rmSync(spec.rootDir, { recursive: true, force: true });
    },
  };
}
