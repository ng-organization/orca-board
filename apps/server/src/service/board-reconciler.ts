import {
  LOCAL_MACHINE_CODE,
  OTHER_PROJECT_ID,
  OTHER_PROJECT_SUMMARY,
  resolveRemoteProjectAlias,
  type AgentId,
  type AgentProvider,
  type AgentSummary,
  type MachineCode,
  type PlainTerminalSummary,
  type ProjectSummary,
  type RemoteProjectAliasTarget,
  type RemoteRepoProjectId,
  type TerminalId,
} from "@orca-board/contract";
import type { KnownCommandRule } from "../adapters/config-schema.ts";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { sanitizeExecutableName, sanitizeTerminalTitle } from "../adapters/path-scrubber.ts";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import type { StoragePort, StoredAgentRecord } from "../adapters/sqlite-store.ts";
import { displayNameFields, persistedDisplayName } from "./agent-display-name.ts";
import { computeAgentInstanceKey } from "./agent-instance-key.ts";
import { parseHerdrSeenLabel, type TerminalParentLabels } from "./board-helpers.ts";
import { pinnedAtField, sameVendorReviewField } from "./pin-label.ts";
import {
  classifyTerminalExit,
  computeLiveAgentStatus,
  describeAgentActivity,
  extractPlainTerminalDisplayName,
  resolveAgentDisplayParts,
  type AgentDisplayParts,
} from "./status-calculator.ts";

export interface ResolvedMachineTarget {
  readonly machineCode: MachineCode;
  readonly hcMachineName: string | null;
  readonly machineLabel?: string | null;
  readonly machineConnected: boolean;
}

function resolveMachineTargetLabel(info: ResolvedMachineTarget): string | null {
  return info.machineLabel !== undefined ? info.machineLabel : info.hcMachineName;
}

export type ReconcileOutcome =
  | { readonly action: "remove"; readonly deletePersisted: boolean }
  | {
      readonly action: "publish";
      readonly summary: AgentSummary;
      readonly project: ProjectSummary;
      readonly activity: string | null;
    };

export function getEffectiveCwd(terminal: HerdrTerminal): string {
  const fgCwd = terminal.foreground?.cwd;
  return fgCwd !== undefined && fgCwd.length > 0 ? fgCwd : terminal.cwd;
}

function computeStatusSinceIso(params: {
  readonly terminal: HerdrTerminal;
  readonly nextStatus: AgentSummary["status"];
  readonly nextWaitingKind: AgentSummary["waitingKind"];
  readonly prev: AgentSummary | undefined;
}): string {
  const { terminal, prev } = params;
  if (
    terminal.state === "finished" &&
    terminal.finished_ms !== null &&
    terminal.finished_ms !== undefined
  ) {
    return new Date(terminal.finished_ms).toISOString();
  }
  const sameStatus =
    prev !== undefined &&
    prev.status === params.nextStatus &&
    prev.waitingKind === params.nextWaitingKind;
  if (sameStatus) {
    if (terminal.status_ms !== null && terminal.status_ms !== undefined) {
      const reportedIso = new Date(terminal.status_ms).toISOString();
      return reportedIso > prev.statusSince ? reportedIso : prev.statusSince;
    }
    return prev.statusSince;
  }
  if (terminal.status_ms !== null && terminal.status_ms !== undefined) {
    return new Date(terminal.status_ms).toISOString();
  }
  return new Date(terminal.created_ms).toISOString();
}

export function buildRestoredProject(
  record: StoredAgentRecord,
  remoteProjectAliases?: ReadonlyMap<RemoteRepoProjectId, RemoteProjectAliasTarget>,
): ProjectSummary | null {
  if (
    record.lastProjectId === null ||
    record.lastProjectKind === null ||
    record.lastProjectName === null
  ) {
    return null;
  }
  if (
    record.lastProjectKind === "remote_repo" &&
    record.lastProjectId.startsWith("repo:")
  ) {
    const resolved = resolveRemoteProjectAlias(
      record.lastProjectId,
      record.lastProjectName,
      remoteProjectAliases,
    );
    return {
      kind: "remote_repo",
      id: resolved.projectId ?? record.lastProjectId,
      machineCode: null,
      name: resolved.projectName ?? record.lastProjectName,
    };
  }
  if (
    record.lastProjectKind === "local" &&
    record.lastProjectId.startsWith("local:")
  ) {
    return {
      kind: "local",
      id: record.lastProjectId,
      machineCode: record.machineCode,
      name: record.lastProjectName,
    };
  }
  if (
    record.lastProjectKind === "other" &&
    record.lastProjectId === OTHER_PROJECT_ID
  ) {
    return OTHER_PROJECT_SUMMARY;
  }
  return null;
}

/** Status of a finished agent kept on the board: a crash is an error, an unknown exit is not. */
export function retainedExitStatus(
  record: Pick<StoredAgentRecord, "crashedAt">,
): "error" | "unreported" {
  return record.crashedAt === null ? "unreported" : "error";
}

export function isRetainedCrashTerminal(params: {
  readonly terminal: HerdrTerminal;
  readonly nowDate: Date;
  readonly crashedAgentRetentionHours: number;
}): boolean {
  if (classifyTerminalExit(params.terminal) === "normal") return false;
  const crashMs = params.terminal.finished_ms ?? params.nowDate.getTime();
  const expiresAtIso = new Date(
    crashMs + params.crashedAgentRetentionHours * 3600 * 1000,
  ).toISOString();
  return expiresAtIso > params.nowDate.toISOString();
}

export function resolveTerminalOwnProject(params: {
  readonly terminal: HerdrTerminal;
  readonly machineInfo: ResolvedMachineTarget;
  readonly projectResolver: ProjectResolverPort;
}): Promise<ProjectSummary> {
  return params.projectResolver.resolveProject({
    machineCode: params.machineInfo.machineCode,
    hcMachineName: params.machineInfo.hcMachineName,
    cwd: getEffectiveCwd(params.terminal),
    machineConnected: params.machineInfo.machineConnected,
  });
}

export function machineReachabilityField(
  machineInfo: Pick<ResolvedMachineTarget, "machineCode" | "machineConnected">,
): { readonly machineReachable?: false } {
  return machineInfo.machineCode !== LOCAL_MACHINE_CODE &&
    !machineInfo.machineConnected
    ? { machineReachable: false }
    : {};
}

export function projectFinishedTerminal(params: {
  readonly terminal: HerdrTerminal;
  readonly machineInfo: ResolvedMachineTarget;
  readonly agentId: AgentId;
  readonly terminalId: TerminalId;
  readonly parentLabels: TerminalParentLabels;
  readonly provider: AgentProvider;
  readonly prevSummary?: AgentSummary | undefined;
  readonly nowDate: Date;
  readonly crashedAgentRetentionHours: number;
  readonly project: ProjectSummary;
  readonly store: StoragePort;
  readonly homeDir?: string;
  readonly extraKnownCommands?: readonly KnownCommandRule[];
}): ReconcileOutcome {
  const exit = classifyTerminalExit(params.terminal);
  if (exit === "normal") {
    return { action: "remove", deletePersisted: true };
  }
  const crashMs = params.terminal.finished_ms ?? params.nowDate.getTime();
  const nowIso = params.nowDate.toISOString();
  const expiresAtIso = new Date(
    crashMs + params.crashedAgentRetentionHours * 3600 * 1000,
  ).toISOString();
  if (expiresAtIso <= nowIso) {
    return { action: "remove", deletePersisted: true };
  }

  const { project } = params;
  const finishedAtIso = new Date(crashMs).toISOString();
  const displayParts = resolveAgentDisplayParts(params.terminal, params.homeDir, project.name);
  const labelSeenTurn = parseHerdrSeenLabel(params.terminal.labels);
  const persistedProjectFields =
    project.kind === "resolving"
      ? {}
      : { lastProjectId: project.id, lastProjectKind: project.kind, lastProjectName: project.name };
  // An expiry without `crashedAt` marks an unknown exit; `retainedExitStatus` reads it back after a restart.
  const crashedAt = exit === "crashed" ? finishedAtIso : null;
  params.store.upsertAgentRecord({
    agentId: params.agentId, terminalId: params.terminalId, machineCode: params.machineInfo.machineCode,
    provider: params.provider, crashedAt, crashExpiresAt: expiresAtIso,
    ...persistedProjectFields,
    lastName: persistedDisplayName(displayParts), updatedAt: nowIso,
    ...(labelSeenTurn !== null ? { readUpToTurn: labelSeenTurn } : {}),
  });
  const instanceKey = computeAgentInstanceKey(params.terminal, params.prevSummary?.instanceKey, params.extraKnownCommands);
  const summary: AgentSummary = {
    id: params.agentId, terminalId: params.terminalId, machineCode: params.machineInfo.machineCode,
    machineLabel: resolveMachineTargetLabel(params.machineInfo), projectId: project.id,
    ...displayNameFields(displayParts), ...pinnedAtField(params.terminal.labels), ...sameVendorReviewField(params.terminal.labels), ...params.parentLabels,
    provider: params.provider, status: retainedExitStatus({ crashedAt }), waitingKind: null, statusSince: finishedAtIso,
    activity: null, turnSeq: params.terminal.turn,
    ...(instanceKey !== undefined ? { instanceKey } : {}),
    ...machineReachabilityField(params.machineInfo),
  };
  return { action: "publish", summary, project, activity: null };
}

function buildLiveSummary(params: {
  readonly agentId: AgentId; readonly terminalId: TerminalId;
  readonly labels: Readonly<Record<string, string>>; readonly parentLabels: TerminalParentLabels;
  readonly machineInfo: ResolvedMachineTarget; readonly project: ProjectSummary;
  readonly displayParts: AgentDisplayParts; readonly provider: AgentProvider;
  readonly computed: ReturnType<typeof computeLiveAgentStatus>;
  readonly statusSince: string; readonly activity: string | null; readonly turnSeq: number;
  readonly instanceKey?: string;
}): AgentSummary {
  const base = {
    id: params.agentId, terminalId: params.terminalId, machineCode: params.machineInfo.machineCode,
    machineLabel: resolveMachineTargetLabel(params.machineInfo), projectId: params.project.id,
    ...displayNameFields(params.displayParts), ...pinnedAtField(params.labels), ...sameVendorReviewField(params.labels), ...params.parentLabels,
    provider: params.provider, statusSince: params.statusSince, activity: params.activity,
    turnSeq: params.turnSeq,
    ...(params.instanceKey !== undefined ? { instanceKey: params.instanceKey } : {}),
    ...machineReachabilityField(params.machineInfo),
  };
  return params.computed.status === "waiting"
    ? { ...base, status: "waiting", waitingKind: params.computed.waitingKind }
    : { ...base, status: params.computed.status, waitingKind: null };
}

export function projectLiveTerminal(params: {
  readonly terminal: HerdrTerminal;
  readonly machineInfo: ResolvedMachineTarget;
  readonly agentId: AgentId;
  readonly terminalId: TerminalId;
  readonly parentLabels: TerminalParentLabels;
  readonly provider: AgentProvider;
  readonly prevSummary: AgentSummary | undefined;
  readonly nowIso: string;
  readonly project: ProjectSummary;
  readonly store: StoragePort;
  readonly homeDir?: string;
  readonly waitingForBackground?: boolean;
  readonly extraKnownCommands?: readonly KnownCommandRule[];
}): ReconcileOutcome {
  const { project } = params;
  const displayParts = resolveAgentDisplayParts(params.terminal, params.homeDir, project.name);
  const labelSeenTurn = parseHerdrSeenLabel(params.terminal.labels);
  const persistedProjectFields =
    project.kind === "resolving"
      ? {}
      : { lastProjectId: project.id, lastProjectKind: project.kind, lastProjectName: project.name };
  const saved = params.store.upsertAgentRecord({
    agentId: params.agentId, terminalId: params.terminalId, machineCode: params.machineInfo.machineCode,
    provider: params.provider, crashedAt: null, crashExpiresAt: null,
    ...persistedProjectFields,
    lastName: persistedDisplayName(displayParts), updatedAt: params.nowIso,
    ...(labelSeenTurn !== null ? { readUpToTurn: labelSeenTurn } : {}),
  });
  const computed = computeLiveAgentStatus({
    status: params.terminal.status, reported: params.terminal.reported,
    turn: params.terminal.turn, readUpToTurn: saved.readUpToTurn,
    records: params.terminal.records,
    ...(params.waitingForBackground !== undefined ? { waitingForBackground: params.waitingForBackground } : {}),
  });
  const statusSince = computeStatusSinceIso({
    terminal: params.terminal, nextStatus: computed.status,
    nextWaitingKind: computed.waitingKind, prev: params.prevSummary,
  });
  const activity = describeAgentActivity(params.terminal, params.provider, params.prevSummary);
  const instanceKey = computeAgentInstanceKey(params.terminal, params.prevSummary?.instanceKey, params.extraKnownCommands);
  const summary = buildLiveSummary({
    agentId: params.agentId, terminalId: params.terminalId, labels: params.terminal.labels,
    parentLabels: params.parentLabels, machineInfo: params.machineInfo,
    project, displayParts, provider: params.provider, computed, statusSince, activity,
    turnSeq: params.terminal.turn, ...(instanceKey !== undefined ? { instanceKey } : {}),
  });
  return { action: "publish", summary, project, activity };
}

export function projectLivePlainTerminal(params: {
  readonly terminal: HerdrTerminal;
  readonly machineInfo: ResolvedMachineTarget;
  readonly terminalId: TerminalId;
  readonly parentLabels: TerminalParentLabels;
  readonly project: ProjectSummary;
  readonly homeDir?: string;
}): { readonly summary: PlainTerminalSummary; readonly project: ProjectSummary } {
  const { project } = params;
  const rawCommand = params.terminal.foreground?.name ?? params.terminal.argv[0] ?? null;
  const summary: PlainTerminalSummary = {
    id: params.terminalId, machineCode: params.machineInfo.machineCode,
    machineLabel: resolveMachineTargetLabel(params.machineInfo), projectId: project.id,
    name: extractPlainTerminalDisplayName(params.terminal),
    ...pinnedAtField(params.terminal.labels), ...sameVendorReviewField(params.terminal.labels), ...params.parentLabels,
    title: sanitizeTerminalTitle(params.terminal.title, params.homeDir),
    command: sanitizeExecutableName(rawCommand),
    startedAt: new Date(params.terminal.created_ms).toISOString(),
    ...machineReachabilityField(params.machineInfo),
  };
  return { summary, project };
}
