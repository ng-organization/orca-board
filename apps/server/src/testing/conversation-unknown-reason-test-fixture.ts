// 「没查到」原因的后台夹具：真的会话定位器 + 真的对话服务，只把本机进程、另一台电脑和看板上的终端换成假的。
// 终端状态（轮数、进程号、退没退出、标签）由测试随时改；read() 返回对外输出里跟「没查到」有关的几个字段。
import {
  AgentIdSchema, ConversationSessionIdSchema, GetConversationOutputSchema, LOCAL_MACHINE_CODE, MachineCodeSchema, RemoteRepoProjectIdSchema,
  TerminalIdSchema, type AgentProvider,
} from "@orca-board/contract";
import { z } from "zod";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { HerdrTerminalSchema, type HerdrClientPort } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { PerMachineSerialQueue } from "../adapters/remote-file-slice-reader.ts";
import { createSessionLocator } from "../adapters/session-locator.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import type { AgentRuntimeTarget, BoardService } from "../service/board-service.ts";
import { createConversationService } from "../service/conversation-service.ts";
import type { HarnessSpec } from "./session-locate-cache-test-fixture.ts";

const PROJECT = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");
const NOW = new Date("2026-12-23T01:00:00.000Z");

const ViewSchema = z.object({
  mode: z.string(),
  emptyReason: z.string().optional(),
  unknownReason: z.string().optional(),
  possiblyOutdated: z.unknown().optional(),
  sessionId: z.string().nullable(),
  telemetry: z.object({
    modelId: z.string().nullable(),
    contextUsage: z.unknown(),
    contextUsageMissing: z.unknown().optional(),
    modelUnknownReason: z.string().optional(),
  }),
});
export type ConversationReasonView = z.infer<typeof ViewSchema>;

interface ReasonTerminal {
  provider: AgentProvider;
  turn: number;
  finished: boolean;
  /** false：终端没有报进程号。 */
  hasPid: boolean;
  labels: Record<string, string>;
  argv: string[];
}

export interface ReasonHarness {
  readonly terminal: ReasonTerminal;
  /** 记一段以前存过的对话。 */
  saveSession(sessionId: string, filePath: string): void;
  read(): Promise<ConversationReasonView>;
  close(): void;
}

function buildRuntime(spec: HarnessSpec, state: ReasonTerminal, remote: boolean): AgentRuntimeTarget {
  const id = AgentIdSchema.parse(remote ? "m2:t1" : "m1:t1");
  const machineCode = remote ? MachineCodeSchema.parse("m2") : LOCAL_MACHINE_CODE;
  const { cwd, rootPid, foreground } = spec.terminal;
  const terminal = HerdrTerminalSchema.parse({
    address: "t1", name: "worker", labels: state.labels, argv: state.argv, cwd, state: state.finished ? "finished" : "live",
    created_ms: NOW.getTime() - 60_000, turn: state.turn, reported: true, status: { state: "idle" },
    pid: state.hasPid ? rootPid : null, foreground: state.hasPid ? { ...foreground, argv: state.argv, cwd } : null,
  });
  return {
    terminal, hcAddress: "t1",
    machineInfo: { machineCode, hcMachineName: remote ? "box-b" : null, machineConnected: true },
    project: { kind: "remote_repo", id: PROJECT, machineCode: null, name: "demo" },
    summary: {
      id, terminalId: TerminalIdSchema.parse(id), machineCode, machineLabel: null, projectId: PROJECT, name: "worker",
      provider: state.provider, status: "idle", waitingKind: null, turnSeq: state.turn, statusSince: NOW.toISOString(),
      activity: null, parentTerminalId: null, roleLabel: null, groupLabel: null,
    },
  };
}

function boardOf(getRuntime: () => AgentRuntimeTarget): BoardService {
  const unused = (): never => { throw new Error("board call not used by the unknown-reason tests"); };
  return {
    getAgentRuntime: getRuntime, onAgentLifecycleChange: () => () => undefined, notifyConversationUpdated: () => undefined,
    pollMachinesOnce: unused, listMachineStates: unused, listAgents: unused, subscribeEvents: unused, markAgentRead: unused, stop: unused,
    start: unused, watchTerminalScreen: unused, readTerminalScreen: unused, getTerminalRuntime: unused, pruneExpiredCrashesOnce: unused,
  };
}

/** remoteLocateReply：给了就把终端放到另一台电脑上，那边的定位脚本打印这个结果。 */
export function createReasonHarness(spec: HarnessSpec, remoteLocateReply?: Readonly<Record<string, unknown>>): ReasonHarness {
  const remote = remoteLocateReply !== undefined;
  const state: ReasonTerminal = { provider: spec.terminal.provider, turn: 3, finished: false, hasPid: true, labels: {}, argv: [...spec.terminal.foreground.argv] };
  const runtimeNow = (): AgentRuntimeTarget => buildRuntime(spec, state, remote);
  const unused = (): never => { throw new Error("herdr-core call not used by the unknown-reason tests"); };
  const herdrClient: HerdrClientPort = {
    execOnMachine: () => Promise.resolve(fakeHcExecResult({ stdout: `${JSON.stringify(remoteLocateReply)}\n` })),
    isConnected: () => true, close: () => Promise.resolve(), listMachines: unused, listTerminals: unused, start: unused,
  };
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const remoteQueue = new PerMachineSerialQueue();
  const localProbe = { ...spec.host.createProbe(), inspectLocalProcess: (pid: number) => spec.host.inspectProcess(pid) };
  const service = createConversationService({
    boardService: boardOf(runtimeNow), store, herdrClient, remoteQueue, logger: createNoopLogger(), now: () => NOW,
    sessionLocator: createSessionLocator({ localProbe, claudeHomeDir: spec.claudeHomeDir, herdrClient, remoteQueue, remoteExecTimeoutSeconds: 5 }),
    localFileReader: spec.host.createFileReader(), homeDir: spec.rootDir, remoteExecTimeoutSeconds: 5,
  });
  return {
    terminal: state,
    saveSession: (sessionId, filePath) => {
      store.upsertConversationSession({
        agentId: runtimeNow().summary.id, sessionId: ConversationSessionIdSchema.parse(sessionId), provider: state.provider,
        filePath, fullFilePath: null, nowIso: NOW.toISOString(), markCurrent: true,
      });
    },
    read: async () => {
      const result = await service.getConversation({ kind: "owner" }, { agentId: runtimeNow().summary.id });
      if (!result.ok) throw new Error(`getConversation failed: ${result.code}`);
      return ViewSchema.parse(GetConversationOutputSchema.parse(result.output));
    },
    close: () => { service.close(); store.close(); },
  };
}
