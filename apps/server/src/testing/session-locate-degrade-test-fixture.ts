// #1035 验收测试夹具：找对话文件失败时降级。
// 真用 createSessionLocator、createConversationService、createOwnerSendService 和 createHttpApp（进程内 app.request，不开端口），
// 只把「本机进程探测器」（LocalProcessProbe）、herdr-core 客户端、发话通道和看板状态换成假的：
// - 进程探测器可随时切成「列进程失败」：抛出的错误和 Node execFile 跑外部命令超时被杀或异常退出时抛出的同形；
// - 没失败时，进程树是 根进程 → 活跃 Claude Code 进程，活跃进程的 <claudeHome>/sessions/<pid>.json 指向临时目录里的对话文件；
// - herdr-core 的 machine.exec 由测试给（另一台电脑上的定位命令走这里）；
// - 日志全部记下来，测试按级别查。
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentIdSchema, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, ConversationSessionIdSchema, LOCAL_MACHINE_CODE,
  MachineCodeSchema, RemoteRepoProjectIdSchema, TerminalIdSchema, parseJson,
  type AgentId, type AgentSummary, type SendableAgentStatus,
} from "@orca-board/contract";
import type { Hono } from "hono";
import { vi } from "vitest";
import { z } from "zod";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { LocalProcessProbe, ProcessNodeInfo } from "../adapters/process-tree.ts";
import { PerMachineSerialQueue } from "../adapters/remote-file-slice-reader.ts";
import { createSessionLocator } from "../adapters/session-locator.ts";
import { createSqliteStore, type StoragePort } from "../adapters/sqlite-store.ts";
import { createAuthService } from "../service/auth-service.ts";
import type { AgentRuntimeTarget, BoardService } from "../service/board-service.ts";
import { createConversationService } from "../service/conversation-service.ts";
import { createOwnerSendService } from "../service/owner-send-service.ts";
import { StagedImageStore } from "../service/staged-image-store.ts";
import { createHttpApp } from "../api/http-app.ts";

export const LOCAL_AGENT = AgentIdSchema.parse("m1:t1");
export const REMOTE_AGENT = AgentIdSchema.parse("m2:t1");
/** 对话文件里最后一条回复带的字样：接口载荷里出现它，说明读到的是这条会话的正确内容。 */
export const KNOWN_REPLY_MARK = "REPLY_1035_KNOWN_SESSION_READY";

const REMOTE_MACHINE = MachineCodeSchema.parse("m2");
const PROJECT_ID = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");
const SESSION_ID = ConversationSessionIdSchema.parse("sess-1035-known");
const ROOT_PID = 4242;
const FG_PID = 4243;
const NOW = new Date("2026-12-20T09:10:00.000Z");
const PS_CMD = "ps -eo pid=,ppid=,comm=";

export type CommandFailure = "timeout" | "exit";

/** 和 Node execFile 跑外部命令失败时抛出的错误同形：超时被杀（killed、SIGTERM、无退出码）或异常退出（非 0 退出码）。 */
function commandFailureError(failure: CommandFailure, cmd: string): Error {
  return failure === "timeout"
    ? Object.assign(new Error(`Command failed: ${cmd}`), { cmd, killed: true, signal: "SIGTERM", code: null })
    : Object.assign(new Error(`Command failed: ${cmd}\nps: fatal error`), { cmd, killed: false, signal: null, code: 2 });
}

interface RecordedLog {
  readonly level: "operation" | "usage" | "debug" | "info" | "warn" | "error";
  readonly event: string;
}

function createRecordingLogger(logs: RecordedLog[]): ServerLogger {
  const record = (level: RecordedLog["level"]) => (event: string): void => { logs.push({ level, event }); };
  return {
    operation: record("operation"), usage: record("usage"), debug: record("debug"), info: record("info"),
    warn: record("warn"), error: record("error"), registerRemoteMachines: () => undefined, getDroppedCount: () => 0,
  };
}

export interface RuntimeSpec {
  readonly agentId: AgentId;
  readonly status: SendableAgentStatus | "waiting";
  readonly machineConnected?: boolean;
}

function buildRuntime(spec: RuntimeSpec): AgentRuntimeTarget {
  const remote = spec.agentId !== LOCAL_AGENT;
  const waiting = spec.status === "waiting";
  const terminal: HerdrTerminal = {
    address: "t1", name: "worker", parent: null, labels: {}, argv: ["claude"], state: "live", cwd: "/workspace/demo",
    created_ms: 1_700_000_000_000, title: "", turn: 1, reported: true, pid: ROOT_PID,
    status: waiting ? { state: "blocked", kind: "permission", app: "claude-code" } : { state: spec.status === "working" ? "working" : "idle", app: "claude-code" },
    foreground: { name: "claude", pid: FG_PID, argv: ["claude"], cwd: "/workspace/demo" },
  };
  const machineCode = remote ? REMOTE_MACHINE : LOCAL_MACHINE_CODE;
  const common = {
    id: spec.agentId, terminalId: TerminalIdSchema.parse(spec.agentId), machineCode, machineLabel: remote ? "box-b" : "local",
    projectId: PROJECT_ID, name: "worker", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code",
    statusSince: "2026-12-20T09:00:00.000Z", activity: null, turnSeq: 1,
  } as const;
  const summary: AgentSummary = spec.status === "waiting"
    ? { ...common, status: "waiting", waitingKind: "approval" }
    : { ...common, status: spec.status, waitingKind: null };
  return {
    summary,
    project: { kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "demo" },
    terminal, hcAddress: "t1",
    machineInfo: { machineCode, hcMachineName: remote ? "box-b" : null, machineConnected: spec.machineConnected ?? true },
  };
}

/** 可切换的本机进程探测器：failure 为 null 时一切正常，否则列进程按给定方式失败。 */
interface ProbeControl { failure: CommandFailure | null }

function createSwitchableProbe(control: ProbeControl, claudeHomeDir: string, convFile: string): LocalProcessProbe {
  const procs: readonly ProcessNodeInfo[] = [
    { pid: ROOT_PID, ppid: 1, startTimeTicks: null },
    { pid: FG_PID, ppid: ROOT_PID, startTimeTicks: null },
  ];
  const sessionJson = JSON.stringify({ sessionId: SESSION_ID, pid: FG_PID, cwd: "/workspace/demo", transcriptPath: convFile });
  return {
    listProcesses: () => (control.failure === null ? Promise.resolve(procs) : Promise.reject(commandFailureError(control.failure, PS_CMD))),
    listOpenFiles: () => Promise.resolve([]),
    readFileText: (path) => Promise.resolve(path === join(claudeHomeDir, "sessions", `${String(FG_PID)}.json`) ? sessionJson : null),
    fileExists: (path) => Promise.resolve(path === convFile),
    listDirEntries: () => Promise.resolve([]),
  };
}

function writeConversationFile(file: string): void {
  const lines = [
    { type: "user", timestamp: "2026-12-20T09:00:01.000Z", message: { content: "Owner asks for a status update." } },
    { type: "assistant", timestamp: "2026-12-20T09:00:02.000Z", message: { content: [{ type: "text", text: `${KNOWN_REPLY_MARK} all good.` }] } },
  ];
  writeFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(""), "utf8");
}

function createFakeBoardService(getRuntime: () => AgentRuntimeTarget): BoardService {
  return {
    start: vi.fn(), stop: vi.fn(), listAgents: vi.fn(), markAgentRead: vi.fn(), subscribeEvents: vi.fn(),
    listMachineStates: vi.fn(), pollMachinesOnce: vi.fn(), pruneExpiredCrashesOnce: vi.fn(),
    getAgentRuntime: (id) => (id === getRuntime().summary.id ? getRuntime() : null), getTerminalRuntime: vi.fn(),
    notifyConversationUpdated: vi.fn(), onAgentLifecycleChange: () => () => undefined,
    readTerminalScreen: vi.fn(), watchTerminalScreen: vi.fn(),
  };
}

export interface DegradeHarness {
  readonly control: ProbeControl;
  readonly logs: RecordedLog[];
  readonly store: StoragePort;
  readonly sendToTerminal: ReturnType<typeof vi.fn<HerdrDispatchPort["sendToTerminal"]>>;
  readonly execOnMachine: ReturnType<typeof vi.fn<HerdrClientPort["execOnMachine"]>>;
  readonly seedKnownSession: () => void;
  readonly getConversation: () => Promise<HttpReply>;
  readonly postMessage: (body: Readonly<Record<string, unknown>>, extraHeaders?: Readonly<Record<string, string>>) => Promise<HttpReply>;
  readonly close: () => void;
}

export interface HttpReply {
  readonly status: number;
  readonly text: string;
  readonly code: string | null;
  readonly retryable: boolean | null;
}

const ErrorBodySchema = z.object({
  code: z.string().optional(),
  data: z.object({ retryable: z.boolean().optional() }).optional(),
});

async function toReply(res: Response): Promise<HttpReply> {
  const text = await res.text();
  const parsed = ErrorBodySchema.safeParse(parseJson(text, z.unknown()));
  const body = parsed.success ? parsed.data : {};
  return { status: res.status, text, code: res.ok ? null : body.code ?? null, retryable: res.ok ? null : body.data?.retryable ?? null };
}

export function createDegradeHarness(runtimeSpec: RuntimeSpec): DegradeHarness {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-1035-degrade-"));
  const convFile = join(rootDir, `${SESSION_ID}.jsonl`);
  writeConversationFile(convFile);
  const control: ProbeControl = { failure: null };
  const logs: RecordedLog[] = [];
  const logger = createRecordingLogger(logs);
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const execOnMachine = vi.fn<HerdrClientPort["execOnMachine"]>(() => Promise.reject(new Error("machine.exec not scripted by this test")));
  const herdrClient: HerdrClientPort = {
    start: vi.fn(), listTerminals: vi.fn(), listMachines: vi.fn(), execOnMachine, isConnected: () => true, close: vi.fn(),
  };
  const sendToTerminal = vi.fn<HerdrDispatchPort["sendToTerminal"]>(() => Promise.resolve({ started: true, status: "working", turn: 2 }));
  const herdrDispatch: HerdrDispatchPort = { sendToTerminal, runTerminal: vi.fn() };
  const runtime = buildRuntime(runtimeSpec);
  const boardService = createFakeBoardService(() => runtime);
  const remoteQueue = new PerMachineSerialQueue();
  const sessionLocator = createSessionLocator({
    herdrClient, remoteQueue, remoteExecTimeoutSeconds: 5, claudeHomeDir: join(rootDir, "claude-home"),
    localProbe: createSwitchableProbe(control, join(rootDir, "claude-home"), convFile),
  });
  const now = (): Date => NOW;
  const conversationService = createConversationService({
    boardService, herdrClient, store, sessionLocator, logger, remoteQueue, remoteExecTimeoutSeconds: 5, homeDir: rootDir, now,
  });
  const stagedImages = new StagedImageStore({ herdrClient, logger, cleanupIntervalMs: 0, unusedTtlMs: 1_000, usedTtlMs: 2_000 });
  const ownerSendService = createOwnerSendService({
    boardService, conversationService, stagedImages, herdrClient, herdrDispatch, logger, remoteQueue, remoteExecTimeoutSeconds: 5, now,
    inspectLocalProcess: () => Promise.resolve({ alive: true, comm: "claude", argv: ["claude"] }),
    inspectRemoteProcess: () => Promise.resolve({ kind: "ok", status: { alive: true, comm: "claude", argv: ["claude"] } }),
  });
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  const token = authService.ensureOwnerToken();
  const app: Hono = createHttpApp({ authService, boardService, logger, sseHeartbeatSeconds: 20, conversationService, ownerSendService });
  const headers = { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${token}` };
  const base = `http://127.0.0.1:47821/api/agents/${runtime.summary.id}`;
  return {
    control, logs, store, sendToTerminal, execOnMachine,
    seedKnownSession: () => {
      store.upsertConversationSession({
        agentId: runtime.summary.id, sessionId: SESSION_ID, provider: "claude_code", filePath: convFile, fullFilePath: null,
        nowIso: NOW.toISOString(), markCurrent: true,
      });
    },
    getConversation: async () => toReply(await app.request(`${base}/conversation?limit=50`, { method: "GET", headers })),
    postMessage: async (body, extraHeaders = {}) => toReply(await app.request(`${base}/messages`, {
      method: "POST", headers: { ...extraHeaders, ...headers, "content-type": "application/json" }, body: JSON.stringify(body),
    })),
    close: () => {
      conversationService.close();
      stagedImages.close();
      store.close();
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
}
