import {
  OTHER_PROJECT_SUMMARY, type AgentId, type AgentProvider, type AgentSummary,
  type MachineCode, type ProjectSummary, type TerminalId,
} from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { KnownConversationActivityFn } from "./board-conversation-rounds.ts";
import { buildScopedIds, parseHerdrAddress, type TerminalParentLabels } from "./board-helpers.ts";
import type { MachineRegistry, PublishedEntry } from "./board-machine-registry.ts";
import type { ProjectLineageTracker } from "./board-project-grouping.ts";
import {
  isRetainedCrashTerminal, resolveTerminalOwnProject, type ReconcileOutcome, type ResolvedMachineTarget,
} from "./board-reconciler.ts";
import type { BoardEventBus } from "./event-bus.ts";
import { handlePlainTerminalReconcile, type PlainTerminalRegistry } from "./plain-terminal-registry.ts";
import type { StatusClearTracker } from "./status-clear-tracker.ts";

export interface PreparedTerminal {
  readonly terminal: HerdrTerminal;
  readonly machineInfo: ResolvedMachineTarget;
  readonly agentId: AgentId;
  readonly terminalId: TerminalId;
  readonly parentLabels: TerminalParentLabels;
  readonly provider: AgentSummary["provider"] | null;
  readonly ownProject: ProjectSummary;
  readonly conversationActivityAt: string | null;
}

export type PrepareTerminalResult =
  | { readonly status: "unknown_machine" }
  | { readonly status: "removed"; readonly agentId: AgentId }
  | { readonly status: "active"; readonly prepared: PreparedTerminal };

function trackPreparedAddress(params: {
  readonly terminal: HerdrTerminal;
  readonly agentId: AgentId;
  readonly terminalsByAddress: Map<string, HerdrTerminal>;
  readonly addressByAgentId: Map<AgentId, string>;
  readonly preRestartAgentIds: Set<AgentId>;
  readonly statusClearTracker: StatusClearTracker;
}): void {
  const prevAddr = params.addressByAgentId.get(params.agentId);
  if (prevAddr !== undefined && prevAddr !== params.terminal.address) {
    params.statusClearTracker.cancel(prevAddr);
    params.terminalsByAddress.delete(prevAddr);
  }
  params.terminalsByAddress.set(params.terminal.address, params.terminal);
  params.addressByAgentId.set(params.agentId, params.terminal.address);
  params.preRestartAgentIds.delete(params.agentId);
}

function resolveOwnProjectSafely(params: {
  readonly terminal: HerdrTerminal;
  readonly machineInfo: ResolvedMachineTarget;
  readonly terminalId: TerminalId;
  readonly projectResolver: ProjectResolverPort;
  readonly lineage: ProjectLineageTracker;
  readonly logger: ServerLogger;
}): Promise<ProjectSummary> {
  return resolveTerminalOwnProject({
    terminal: params.terminal, machineInfo: params.machineInfo, projectResolver: params.projectResolver,
  // A terminal that already has a project keeps it until the new folder is identified, then moves once.
  }).then((project) => (project.kind === "resolving" ? params.lineage.ownProjects.get(params.terminalId) ?? project : project)).catch((err: unknown) => {
    params.logger.warn("resolve_terminal_project_failed", {
      terminalId: params.terminalId, machineCode: params.machineInfo.machineCode, error: err,
    });
    return params.lineage.ownProjects.get(params.terminalId) ?? OTHER_PROJECT_SUMMARY;
  });
}

async function runPrepareTerminalSafely(
  prepareTerminal: (terminal: HerdrTerminal) => Promise<PrepareTerminalResult>,
  terminal: HerdrTerminal,
  logger: ServerLogger,
): Promise<
  | { readonly ok: true; readonly result: PrepareTerminalResult }
  | { readonly ok: false; readonly reason: string }
> {
  try {
    return { ok: true, result: await prepareTerminal(terminal) };
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    logger.warn("prepare_snapshot_terminal_failed", { address: terminal.address, reason, error: err });
    return { ok: false, reason };
  }
}

const SNAPSHOT_PREPARE_CONCURRENCY = 8;

interface SnapshotPrepareSlot {
  readonly seenAgentIds: Set<AgentId>;
  readonly liveAgentIds: Set<AgentId>;
  readonly seenMachines: Set<MachineCode>;
  readonly preparedList: PreparedTerminal[];
}

interface SnapshotPrepareContext {
  readonly machines: MachineRegistry;
  readonly statusClearTracker: StatusClearTracker;
  readonly terminalsByAddress: Map<string, HerdrTerminal>;
  readonly logger: ServerLogger;
  readonly isRecognizedAgent: (terminal: HerdrTerminal) => boolean;
  readonly prepareTerminal: (terminal: HerdrTerminal) => Promise<PrepareTerminalResult>;
}

const createSnapshotSlot = (): SnapshotPrepareSlot => ({
  seenAgentIds: new Set(), liveAgentIds: new Set(), seenMachines: new Set(), preparedList: [],
});

export async function prepareSnapshotTerminalsBounded(
  params: SnapshotPrepareContext & { readonly terminals: readonly HerdrTerminal[] },
): Promise<SnapshotPrepareSlot> {
  const slots = params.terminals.map(createSnapshotSlot);
  let nextIndex = 0;
  const errors: unknown[] = [];
  const workerCount = Math.min(SNAPSHOT_PREPARE_CONCURRENCY, params.terminals.length);
  await Promise.allSettled(
    Array.from({ length: workerCount }, async () => {
      try {
        while (errors.length === 0 && nextIndex < params.terminals.length) {
          const index = nextIndex++;
          const terminal = params.terminals[index];
          const slot = slots[index];
          if (terminal !== undefined && slot !== undefined) {
            await prepareSnapshotTerminalForBoard({ ...params, terminal, ...slot });
          }
        }
      } catch (error: unknown) {
        errors.push(error);
      }
    }),
  );
  if (errors.length > 0) throw errors[0];
  const merged = createSnapshotSlot();
  for (const slot of slots) {
    slot.seenAgentIds.forEach((id) => merged.seenAgentIds.add(id));
    slot.liveAgentIds.forEach((id) => merged.liveAgentIds.add(id));
    slot.seenMachines.forEach((code) => merged.seenMachines.add(code));
    merged.preparedList.push(...slot.preparedList);
  }
  return merged;
}

async function prepareSnapshotTerminalForBoard(
  params: SnapshotPrepareContext & SnapshotPrepareSlot & { readonly terminal: HerdrTerminal },
): Promise<void> {
  const { terminal } = params;
  const info = params.machines.resolveForAddress(terminal.address);
  if (
    info !== null &&
    params.statusClearTracker.shouldDeferSnapshot(terminal, () => params.isRecognizedAgent(terminal))
  ) {
    params.terminalsByAddress.set(terminal.address, terminal);
    const deferredId = buildScopedIds(info.machineCode, parseHerdrAddress(terminal.address).rawLocalId).agentId;
    params.seenAgentIds.add(deferredId);
    if (terminal.state === "live") params.liveAgentIds.add(deferredId);
    params.seenMachines.add(info.machineCode);
    return;
  }
  const safe = await runPrepareTerminalSafely(params.prepareTerminal, terminal, params.logger);
  if (!safe.ok || safe.result.status === "unknown_machine") return;
  const agentId = safe.result.status === "removed" ? safe.result.agentId : safe.result.prepared.agentId;
  params.seenAgentIds.add(agentId);
  if (terminal.state === "live") params.liveAgentIds.add(agentId);
  const resolved = info ?? params.machines.resolveForAddress(terminal.address);
  if (resolved !== null) params.seenMachines.add(resolved.machineCode);
  if (safe.result.status === "active") params.preparedList.push(safe.result.prepared);
}

export async function prepareTerminalForBoard(params: {
  readonly terminal: HerdrTerminal;
  readonly getMachineInfo: (address: string) => ResolvedMachineTarget | null;
  readonly syncAndGetMachineInfo: (address: string) => Promise<ResolvedMachineTarget | null>;
  readonly terminalsByAddress: Map<string, HerdrTerminal>;
  readonly addressByAgentId: Map<AgentId, string>;
  readonly preRestartAgentIds: Set<AgentId>;
  readonly statusClearTracker: StatusClearTracker;
  readonly machines: MachineRegistry;
  readonly recognizeProvider: (terminal: HerdrTerminal, agentId: AgentId) => AgentProvider | null;
  readonly nowDate: Date;
  readonly crashedAgentRetentionHours: number;
  readonly projectResolver: ProjectResolverPort;
  readonly lineage: ProjectLineageTracker;
  readonly logger: ServerLogger;
  /** Only looks up what the last read found; must never wait for a file (#1356). */
  readonly probeConversationActivity?: KnownConversationActivityFn;
  readonly onFinishedRemove: (agentId: AgentId, terminalId: TerminalId) => void;
}): Promise<PrepareTerminalResult> {
  const { terminal } = params;
  const machineInfo = params.getMachineInfo(terminal.address) ?? (await params.syncAndGetMachineInfo(terminal.address));
  if (machineInfo === null) return { status: "unknown_machine" };
  const { agentId, terminalId } = buildScopedIds(machineInfo.machineCode, parseHerdrAddress(terminal.address).rawLocalId);
  trackPreparedAddress({ ...params, agentId });
  const parentLabels = params.machines.extractParentLabels(terminal, machineInfo.machineCode);
  const provider = params.recognizeProvider(terminal, agentId);
  if (terminal.state === "finished" && (provider === null || !isRetainedCrashTerminal(params))) {
    params.lineage.delete(terminalId);
    params.onFinishedRemove(agentId, terminalId);
    return { status: "removed", agentId };
  }
  const conversationActivityAt =
    provider !== null && terminal.state === "live"
      ? (params.probeConversationActivity?.({ agentId, provider, terminal, machineInfo }) ?? null)
      : null;
  const ownProject = await resolveOwnProjectSafely({ ...params, machineInfo, terminalId });
  return {
    status: "active",
    prepared: { terminal, machineInfo, agentId, terminalId, parentLabels, provider, ownProject, conversationActivityAt },
  };
}

export interface ApplyPreparedTerminalParams {
  readonly prepared: PreparedTerminal;
  readonly lineage: ProjectLineageTracker;
  readonly plainTerminals: PlainTerminalRegistry;
  readonly publishedByAgentId: ReadonlyMap<AgentId, PublishedEntry>;
  readonly projectsById: Map<string, ProjectSummary>;
  readonly store: StoragePort;
  readonly eventBus: BoardEventBus;
  readonly nowDate: Date;
  readonly crashedAgentRetentionHours: number;
  readonly homeDir?: string;
  readonly projectAgent: (input: {
    readonly terminal: HerdrTerminal;
    readonly machineInfo: ResolvedMachineTarget;
    readonly agentId: AgentId;
    readonly terminalId: TerminalId;
    readonly parentLabels: TerminalParentLabels;
    readonly provider: AgentSummary["provider"];
    readonly prevSummary: AgentSummary | undefined;
    readonly nowDate: Date;
    readonly crashedAgentRetentionHours: number;
    readonly project: ProjectSummary;
    readonly store: StoragePort;
    readonly homeDir?: string;
  }) => ReconcileOutcome;
  readonly removeAgent: (agentId: AgentId, deletePersisted: boolean) => void;
  readonly publishAgent: (
    summary: AgentSummary, project: ProjectSummary, activity: string | null, conversationActivityAt?: string | null,
  ) => void;
  readonly emitFinished: (agentId: AgentId) => void;
}

function applyAgentPreparedTerminal(
  params: ApplyPreparedTerminalParams,
  provider: AgentSummary["provider"],
  project: ProjectSummary,
  nowIso: string,
): void {
  const { prepared } = params;
  params.plainTerminals.remove(prepared.terminalId, params.eventBus, nowIso);
  const outcome = params.projectAgent({
    terminal: prepared.terminal, machineInfo: prepared.machineInfo,
    agentId: prepared.agentId, terminalId: prepared.terminalId,
    parentLabels: prepared.parentLabels, provider,
    prevSummary: params.publishedByAgentId.get(prepared.agentId)?.summary,
    nowDate: params.nowDate, crashedAgentRetentionHours: params.crashedAgentRetentionHours,
    project, store: params.store,
    ...(params.homeDir !== undefined ? { homeDir: params.homeDir } : {}),
  });
  if (outcome.action === "remove") {
    params.lineage.delete(prepared.terminalId);
    params.removeAgent(prepared.agentId, outcome.deletePersisted);
  } else {
    params.publishAgent(outcome.summary, outcome.project, outcome.activity, prepared.conversationActivityAt);
  }
  if (prepared.terminal.state === "finished") params.emitFinished(prepared.agentId);
}

export function applyPreparedTerminalToBoard(params: ApplyPreparedTerminalParams): void {
  const { prepared } = params;
  const project = params.lineage.resolve(prepared.terminalId);
  const nowIso = params.nowDate.toISOString();
  if (prepared.provider === null) {
    params.removeAgent(prepared.agentId, true);
    handlePlainTerminalReconcile({
      terminal: prepared.terminal, machineInfo: prepared.machineInfo,
      terminalId: prepared.terminalId, parentLabels: prepared.parentLabels, project,
      plainTerminals: params.plainTerminals, projectsById: params.projectsById,
      eventBus: params.eventBus, nowIso,
      ...(params.homeDir !== undefined ? { homeDir: params.homeDir } : {}),
    });
    return;
  }
  applyAgentPreparedTerminal(params, prepared.provider, project, nowIso);
}
