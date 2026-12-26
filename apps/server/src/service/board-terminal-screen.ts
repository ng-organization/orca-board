import type { StallRound } from "./board-stall-judgement.ts";
import {
  AgentIdSchema, LOCAL_MACHINE_CODE,
  type AgentId, type AgentProvider, type AgentSummary, type DeviceId,
  type Identity, type ListAgentsOutput, type MachineCode, type MarkAgentReadOutput,
  type OrchestrationLimits,
  type PinTerminalOutput, type ProjectSummary, type QuestionId,
  type QuestionsChangedEvent, type ReadTerminalScreenOutput, type RemoteAliases,
  type RemoteProjectAliasTarget, type RemoteRepoProjectId, type RenameAgentOutput,
  type Segment5BoardEvent, type TerminalId, type TerminalScreenIncompleteReason,
} from "@orca-board/contract";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import { extractHerdrRpcErrorKind } from "../adapters/herdr-actions.ts";
import type { KnownCommandRule } from "../adapters/config-schema.ts";
import type { HerdrClientPort, HerdrTerminal, ScreenReadLane } from "../adapters/herdr-types.ts";
import type { FileSliceReaderPort } from "../adapters/local-file-slice-reader.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import type { PerMachineSerialQueue } from "../adapters/remote-file-slice-reader.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import { isLocalMachineCode, type TerminalParentLabels } from "./board-helpers.ts";
import type { MachineRegistry, MachineRuntimeInfo, PublishedEntry } from "./board-machine-registry.ts";
import {
  projectFinishedTerminal,
  projectLiveTerminal,
  type ReconcileOutcome,
  type ResolvedMachineTarget,
} from "./board-reconciler.ts";
import type { BoardEventBus } from "./event-bus.ts";
import type { WatchTerminalScreenResult } from "./terminal-screen-stream.ts";
import type {
  ResizeTerminalScreenResult,
  SendTerminalScreenInputResult,
} from "./terminal-screen-stream-registry.ts";
import type { PlainTerminalRegistry } from "./plain-terminal-registry.ts";
import type { ActiveMergeTaskSummary, WorkGroupBoardContext } from "./board-activity-state.ts";

export type { ResizeTerminalScreenResult, SendTerminalScreenInputResult };

export interface BoardServiceOptions {
  readonly herdrClient: HerdrClientPort;
  readonly projectResolver: ProjectResolverPort;
  readonly store: StoragePort;
  readonly eventBus: BoardEventBus;
  readonly logger: ServerLogger;
  readonly activityThrottleMs: number;
  readonly crashedAgentRetentionHours: number;
  readonly machinePollIntervalMs: number;
  readonly statusClearGraceMs?: number;
  readonly extraKnownCommands?: readonly KnownCommandRule[];
  readonly remoteAliases?: RemoteAliases;
  readonly localMachineLabel?: string;
  readonly limits?: Pick<OrchestrationLimits, "stallMinutes">;
  readonly sessionLocator?: SessionLocatorPort;
  readonly localFileReader?: FileSliceReaderPort;
  readonly remoteQueue?: PerMachineSerialQueue;
  readonly remoteExecTimeoutSeconds?: number;
  readonly homeDir?: string;
  readonly now?: () => Date;
}

export type MarkReadResult =
  | { readonly ok: true; readonly output: MarkAgentReadOutput }
  | { readonly ok: false; readonly code: "AGENT_NOT_FOUND" };

export type RenameAgentResult =
  | { readonly ok: true; readonly output: RenameAgentOutput }
  | { readonly ok: false; readonly code: "AGENT_NOT_FOUND"; readonly agentId: AgentId }
  | { readonly ok: false; readonly code: "MACHINE_UNREACHABLE"; readonly machineCode: MachineCode }
  | { readonly ok: false; readonly code: "INVALID_INPUT"; readonly field: string }
  | { readonly ok: false; readonly code: "BACKEND_UNAVAILABLE" };

export type PinTerminalResult =
  | { readonly ok: true; readonly output: PinTerminalOutput }
  | { readonly ok: false; readonly code: "TERMINAL_NOT_FOUND"; readonly terminalId: TerminalId }
  | { readonly ok: false; readonly code: "MACHINE_UNREACHABLE"; readonly machineCode: MachineCode }
  | { readonly ok: false; readonly code: "BACKEND_UNAVAILABLE" };

export interface ReadTerminalScreenOptions {
  readonly lane: ScreenReadLane;
}

export interface BoardService {
  start(): Promise<void>;
  stop(): Promise<void>;
  listAgents(identity: Identity): ListAgentsOutput;
  markAgentRead(agentId: AgentId, upToTurn?: number): MarkReadResult;
  renameAgent?(agentId: AgentId, name: string): Promise<RenameAgentResult>;
  pinTerminal?(terminalId: TerminalId, pinned: boolean): Promise<PinTerminalResult>;
  subscribeEvents(afterSeq: number | undefined, signal?: AbortSignal, deviceId?: DeviceId | null): AsyncGenerator<Segment5BoardEvent, void, void>;
  closeDeviceSubscribers?(deviceId: DeviceId): number;
  listMachineStates(): readonly MachineRuntimeInfo[];
  getMachineLabel?(machineCode: MachineCode): string | null;
  getLocalCoreId?(): string | null;
  pollMachinesOnce(): Promise<void>;
  /** Takes the watchdog's latest judgements, from which the "stalled" and prompt marks come. */
  applyStallRound?(round: StallRound): void;
  pruneExpiredCrashesOnce(): void;
  getAgentRuntime(agentId: AgentId): AgentRuntimeTarget | null;
  getTerminalRuntime(terminalId: TerminalId): TerminalRuntimeTarget | null;
  getRemoteProjectAliases?(): ReadonlyMap<RemoteRepoProjectId, RemoteProjectAliasTarget>;
  notifyConversationUpdated(agentId: AgentId, conversationSeq: number): void;
  updateActiveMergeTasks?(tasks: readonly ActiveMergeTaskSummary[]): void;
  updateWorkGroupContext?(context: WorkGroupBoardContext): void;
  notifyQuestionsChanged?(changeKind: QuestionsChangedEvent["changeKind"], questionId: QuestionId | null, pendingCount: number): void;
  onAgentLifecycleChange(listener: AgentLifecycleListener): () => void;
  readTerminalScreen(terminalId: TerminalId, lines: number | undefined, options: ReadTerminalScreenOptions): Promise<ReadTerminalScreenResult>;
  watchTerminalScreen(
    terminalId: TerminalId,
    signal?: AbortSignal,
    dims?: { readonly cols: number; readonly rows: number },
    deviceId?: DeviceId | null,
  ): Promise<WatchTerminalScreenResult>;
  resizeTerminalScreen?(
    terminalId: TerminalId,
    streamId: string,
    cols: number,
    rows: number,
    deviceId?: DeviceId | null,
  ): Promise<ResizeTerminalScreenResult>;
  sendTerminalScreenInput?(
    terminalId: TerminalId,
    streamId: string,
    data: string,
    deviceId?: DeviceId | null,
  ): Promise<SendTerminalScreenInputResult>;
}

export interface AgentRuntimeTarget {
  readonly summary: AgentSummary;
  readonly project: ProjectSummary;
  readonly terminal: HerdrTerminal | null;
  readonly hcAddress: string | null;
  readonly machineInfo: ResolvedMachineTarget;
}

export interface TerminalRuntimeTarget {
  readonly terminalId: TerminalId;
  readonly terminal: HerdrTerminal | null;
  readonly hcAddress: string | null;
  readonly machineInfo: ResolvedMachineTarget;
}

export type AgentLifecycleEvent =
  | { readonly kind: "updated"; readonly agentId: AgentId; readonly status: AgentSummary["status"]; readonly statusSince?: string; readonly turnSeq: number }
  | { readonly kind: "terminal_finished"; readonly agentId: AgentId }
  | { readonly kind: "removed"; readonly agentId: AgentId }
  | { readonly kind: "marked_read"; readonly agentId: AgentId }
  | { readonly kind: "snapshot_reconciled"; readonly liveAgentIds: ReadonlySet<AgentId>; readonly connectedMachines: ReadonlySet<MachineCode>; readonly isInitial: boolean };

export type AgentLifecycleListener = (event: AgentLifecycleEvent) => void;

export type ReadTerminalScreenResult =
  | { readonly ok: true; readonly output: ReadTerminalScreenOutput }
  | { readonly ok: false; readonly code: "TERMINAL_NOT_FOUND"; readonly terminalId: TerminalId }
  | { readonly ok: false; readonly code: "MACHINE_UNREACHABLE"; readonly machineCode: MachineCode };

function resolveRuntimeMachineTarget(
  machines: MachineRegistry,
  machineCode: MachineCode,
  hcAddress: string | null,
): ResolvedMachineTarget {
  if (hcAddress !== null) {
    const fromAddr = machines.resolveForAddress(hcAddress);
    if (fromAddr !== null) return fromAddr;
  }
  const info = machines.getByCode(machineCode);
  return {
    machineCode,
    hcMachineName: info?.hcMachineName ?? null,
    machineLabel: isLocalMachineCode(machineCode)
      ? machines.getLocalMachineLabel()
      : (info?.hcMachineName ?? machines.getMachineLabel(machineCode)),
    machineConnected: isLocalMachineCode(machineCode) || info?.state === "connected",
  };
}

export function lookupAgentRuntime(params: {
  readonly agentId: AgentId;
  readonly publishedByAgentId: ReadonlyMap<AgentId, PublishedEntry>;
  readonly addressByAgentId: ReadonlyMap<AgentId, string>;
  readonly terminalsByAddress: ReadonlyMap<string, HerdrTerminal>;
  readonly machines: MachineRegistry;
}): AgentRuntimeTarget | null {
  const entry = params.publishedByAgentId.get(params.agentId);
  if (entry === undefined) return null;
  const hcAddress = params.addressByAgentId.get(params.agentId) ?? null;
  const terminal = hcAddress !== null ? (params.terminalsByAddress.get(hcAddress) ?? null) : null;
  return {
    summary: entry.summary,
    project: entry.project,
    terminal,
    hcAddress,
    machineInfo: resolveRuntimeMachineTarget(params.machines, entry.summary.machineCode, hcAddress),
  };
}

export function lookupTerminalRuntime(params: {
  readonly terminalId: TerminalId;
  readonly plainTerminals: PlainTerminalRegistry;
  readonly publishedByAgentId: ReadonlyMap<AgentId, PublishedEntry>;
  readonly addressByAgentId: ReadonlyMap<AgentId, string>;
  readonly terminalsByAddress: ReadonlyMap<string, HerdrTerminal>;
  readonly machines: MachineRegistry;
}): TerminalRuntimeTarget | null {
  const agentId = AgentIdSchema.parse(params.terminalId);
  const plain = params.plainTerminals.get(params.terminalId);
  const agent = params.publishedByAgentId.get(agentId);
  if (plain === undefined && agent === undefined) return null;
  const hcAddress = params.addressByAgentId.get(agentId) ?? null;
  const terminal = hcAddress !== null ? (params.terminalsByAddress.get(hcAddress) ?? null) : null;
  const machineCode = plain?.summary.machineCode ?? agent?.summary.machineCode;
  if (machineCode === undefined) return null;
  return {
    terminalId: params.terminalId,
    terminal,
    hcAddress,
    machineInfo: resolveRuntimeMachineTarget(params.machines, machineCode, hcAddress),
  };
}

export function projectAgentTerminal(params: {
  readonly terminal: HerdrTerminal;
  readonly machineInfo: ResolvedMachineTarget;
  readonly agentId: AgentId;
  readonly terminalId: TerminalId;
  readonly parentLabels: TerminalParentLabels;
  readonly provider: AgentProvider;
  readonly prevSummary: AgentSummary | undefined;
  readonly nowDate: Date;
  readonly crashedAgentRetentionHours: number;
  readonly project: ProjectSummary;
  readonly store: StoragePort;
  readonly homeDir?: string;
  readonly waitingForBackground?: boolean;
  readonly extraKnownCommands?: readonly KnownCommandRule[];
}): ReconcileOutcome {
  if (params.terminal.state === "finished") {
    return projectFinishedTerminal({
      terminal: params.terminal,
      machineInfo: params.machineInfo,
      agentId: params.agentId,
      terminalId: params.terminalId,
      parentLabels: params.parentLabels,
      provider: params.provider,
      ...(params.prevSummary !== undefined ? { prevSummary: params.prevSummary } : {}),
      nowDate: params.nowDate,
      crashedAgentRetentionHours: params.crashedAgentRetentionHours,
      project: params.project,
      store: params.store,
      ...(params.homeDir !== undefined ? { homeDir: params.homeDir } : {}),
      ...(params.extraKnownCommands !== undefined ? { extraKnownCommands: params.extraKnownCommands } : {}),
    });
  }
  return projectLiveTerminal({
    terminal: params.terminal,
    machineInfo: params.machineInfo,
    agentId: params.agentId,
    terminalId: params.terminalId,
    parentLabels: params.parentLabels,
    provider: params.provider,
    prevSummary: params.prevSummary,
    nowIso: params.nowDate.toISOString(),
    project: params.project,
    store: params.store,
    ...(params.homeDir !== undefined ? { homeDir: params.homeDir } : {}),
    ...(params.waitingForBackground !== undefined ? { waitingForBackground: params.waitingForBackground } : {}),
    ...(params.extraKnownCommands !== undefined ? { extraKnownCommands: params.extraKnownCommands } : {}),
  });
}

function clampDimension(raw: number | undefined, fallback: number): number {
  return Math.max(1, Math.min(1000, Math.floor(raw ?? fallback)));
}

function mapIncompleteReason(why: string | null | undefined): TerminalScreenIncompleteReason {
  return why === "working" || why === "blocked" || why === "error" ? why : "truncated";
}

export async function executeReadTerminalScreen(params: {
  readonly target: TerminalRuntimeTarget | null;
  readonly terminalId: TerminalId;
  readonly lines: number | undefined;
  readonly lane: ScreenReadLane;
  readonly herdrClient: HerdrClientPort;
  readonly now: () => Date;
}): Promise<ReadTerminalScreenResult> {
  const { target, terminalId } = params;
  if (target === null || target.hcAddress === null) {
    return { ok: false, code: "TERMINAL_NOT_FOUND", terminalId };
  }
  if (
    (target.machineInfo.machineCode !== LOCAL_MACHINE_CODE && !target.machineInfo.machineConnected) ||
    params.herdrClient.readTerminalScreen === undefined
  ) {
    return { ok: false, code: "MACHINE_UNREACHABLE", machineCode: target.machineInfo.machineCode };
  }
  let res;
  try {
    res = await params.herdrClient.readTerminalScreen({
      terminal: target.hcAddress,
      ...(params.lines !== undefined ? { lines: params.lines } : {}),
      lane: params.lane,
    });
  } catch (err: unknown) {
    if (extractHerdrRpcErrorKind(err) === "not_found") {
      return { ok: false, code: "TERMINAL_NOT_FOUND", terminalId };
    }
    return { ok: false, code: "MACHINE_UNREACHABLE", machineCode: target.machineInfo.machineCode };
  }
  const incomplete = !res.complete;
  return {
    ok: true,
    output: {
      terminalId,
      serverTime: params.now().toISOString(),
      cols: clampDimension(target.terminal?.cols, 200),
      rows: clampDimension(target.terminal?.rows, 120),
      content: res.text,
      incomplete,
      incompleteReason: incomplete ? mapIncompleteReason(res.why) : null,
    },
  };
}
