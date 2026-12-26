import {
  DEFAULT_LOCAL_MACHINE_FALLBACK_NAME,
  LOCAL_MACHINE_CODE,
  TerminalIdSchema,
  isInternalMachineCodeLabel,
  type AgentId,
  type AgentSummary,
  type MachineCode,
  type ProjectSummary,
  type RemoteProjectAliasTarget,
  type RemoteRepoProjectId,
  type TerminalId,
} from "@orca-board/contract";
import type { HerdrCoreInfo, HerdrMachineState, HerdrMachineView, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { RemoteMachineSanitizerEntry } from "../adapters/log-sanitizer.ts";
import { truncateUtf16Safe } from "../adapters/path-scrubber.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import { displayNameFields, restoredDisplayParts } from "./agent-display-name.ts";
import { parseHerdrAddress, type TerminalParentLabels } from "./board-helpers.ts";
import {
  buildRestoredProject,
  machineReachabilityField,
  retainedExitStatus,
  type ResolvedMachineTarget,
} from "./board-reconciler.ts";

const MAX_TERMINAL_LABEL_LENGTH = 120;

export function extractTerminalLabel(
  labels: Readonly<Record<string, string>>,
  key: string,
): string | null {
  const raw = labels[key];
  if (raw === undefined || raw.length === 0) return null;
  const cut = truncateUtf16Safe(raw, MAX_TERMINAL_LABEL_LENGTH);
  return cut.length > 0 ? cut : null;
}

export function resolveParentTerminalId(params: {
  readonly rawParent: string | null;
  readonly ownerMachineCode: MachineCode;
  readonly resolvePrefixMachineCode: (prefix: string) => MachineCode | null;
}): TerminalId | null {
  const raw = params.rawParent;
  if (raw === null || raw.length === 0) return null;
  const slashIdx = raw.indexOf("/");
  let targetMachine: MachineCode = LOCAL_MACHINE_CODE;
  let rawLocalId = raw;
  if (slashIdx >= 0) {
    if (slashIdx === 0 || slashIdx === raw.length - 1) return null;
    rawLocalId = raw.slice(slashIdx + 1);
    if (rawLocalId.includes("/")) return null;
    const resolved = params.resolvePrefixMachineCode(raw.slice(0, slashIdx));
    if (resolved === null) return null;
    targetMachine = resolved;
  }
  const safeLocal = rawLocalId.replace(/[^A-Za-z0-9._:-]/gu, "_").slice(0, 128);
  if (safeLocal.length === 0) return null;
  const parsed = TerminalIdSchema.safeParse(`${targetMachine}:${safeLocal}`);
  return parsed.success ? parsed.data : null;
}

export interface MachineRuntimeInfo {
  readonly machineCode: MachineCode;
  readonly hcMachineName: string;
  readonly hcMachineId: string;
  readonly hcSession: string;
  readonly host: string;
  readonly target: string;
  readonly state: HerdrMachineState;
}

export interface PublishedEntry {
  readonly summary: AgentSummary;
  readonly project: ProjectSummary;
}

export interface MachineSyncDiff {
  readonly removedCodes: readonly MachineCode[];
  readonly reconnectedCodes: readonly MachineCode[];
  readonly renamedCodes: readonly MachineCode[];
  readonly sanitizerEntries: readonly RemoteMachineSanitizerEntry[];
}

export class MachineRegistry {
  private readonly store: StoragePort;
  private readonly localMachineLabel: string;
  private readonly machinesByCode = new Map<MachineCode, MachineRuntimeInfo>();
  private readonly machinesByName = new Map<string, MachineRuntimeInfo>();
  private localCore: HerdrCoreInfo | null = null;

  constructor(store: StoragePort, localMachineLabel = DEFAULT_LOCAL_MACHINE_FALLBACK_NAME) {
    this.store = store;
    this.localMachineLabel = localMachineLabel;
  }

  getLocalMachineLabel(): string {
    return this.localMachineLabel;
  }

  getMachineLabel(code: MachineCode): string | null {
    if (code === LOCAL_MACHINE_CODE) return this.localMachineLabel;
    const live = this.machinesByCode.get(code);
    if (live !== undefined) return live.hcMachineName;
    const stored = this.store.listMachines().find((m) => m.machineCode === code);
    const trimmed = stored?.lastHcName.trim() ?? "";
    return trimmed.length > 0 && !isInternalMachineCodeLabel(trimmed) ? trimmed : null;
  }

  setLocalCore(core: HerdrCoreInfo | undefined): void {
    if (core !== undefined) {
      this.localCore = core;
    }
  }

  getLocalCoreId(): string | null {
    return this.localCore?.id ?? null;
  }

  private upsertMachine(
    machine: HerdrMachineView,
    nowIso: string,
    reconnectedCodes: MachineCode[],
    renamedCodes: MachineCode[],
  ): MachineCode {
    const hcSession = machine.session ?? "";
    const code = this.store.ensureMachineCode({
      hcMachineId: machine.id,
      hcSession,
      hcName: machine.name,
      nowIso,
    });
    const prev = this.machinesByCode.get(code);
    if (prev !== undefined && prev.hcMachineName !== machine.name) {
      this.machinesByName.delete(prev.hcMachineName);
      renamedCodes.push(code);
    }
    if (prev !== undefined && prev.state !== "connected" && machine.state === "connected") {
      reconnectedCodes.push(code);
    }
    const nextInfo: MachineRuntimeInfo = {
      machineCode: code,
      hcMachineName: machine.name,
      hcMachineId: machine.id,
      hcSession,
      host: machine.host,
      target: machine.target,
      state: machine.state,
    };
    this.machinesByCode.set(code, nextInfo);
    this.machinesByName.set(machine.name, nextInfo);
    return code;
  }

  private pruneAbsentMachines(seenCodes: ReadonlySet<MachineCode>): MachineCode[] {
    const removedCodes: MachineCode[] = [];
    for (const [code, info] of [...this.machinesByCode.entries()]) {
      if (!seenCodes.has(code)) {
        this.machinesByCode.delete(code);
        this.machinesByName.delete(info.hcMachineName);
        removedCodes.push(code);
      }
    }
    return removedCodes;
  }

  sync(
    machines: readonly HerdrMachineView[],
    nowIso: string,
    pruneMissing: boolean,
  ): MachineSyncDiff {
    const seenCodes = new Set<MachineCode>();
    const reconnectedCodes: MachineCode[] = [];
    const renamedCodes: MachineCode[] = [];
    for (const machine of machines) {
      seenCodes.add(this.upsertMachine(machine, nowIso, reconnectedCodes, renamedCodes));
    }
    const removedCodes = pruneMissing ? this.pruneAbsentMachines(seenCodes) : [];
    const sanitizerEntries: RemoteMachineSanitizerEntry[] = [
      ...this.machinesByCode.values(),
    ].map((info) => ({
      machineCode: info.machineCode,
      name: info.hcMachineName,
      host: info.host,
      target: info.target,
    }));
    return { removedCodes, reconnectedCodes, renamedCodes, sanitizerEntries };
  }

  resolveForAddress(
    address: string,
  ): (ResolvedMachineTarget & { readonly machineLabel: string }) | null {
    const parsed = parseHerdrAddress(address);
    if (parsed.hcMachineName === null) {
      return { machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineLabel: this.localMachineLabel, machineConnected: true };
    }
    const info = this.machinesByName.get(parsed.hcMachineName);
    if (info === undefined) return null;
    return { machineCode: info.machineCode, hcMachineName: info.hcMachineName, machineLabel: info.hcMachineName, machineConnected: info.state === "connected" };
  }

  resolveMachineCodeForParentPrefix(prefix: string): MachineCode | null {
    if (
      this.localCore !== null &&
      (prefix === this.localCore.id || prefix === this.localCore.name)
    ) {
      return LOCAL_MACHINE_CODE;
    }
    const byName = this.machinesByName.get(prefix);
    if (byName !== undefined) return byName.machineCode;
    for (const info of this.machinesByCode.values()) {
      if (info.hcMachineId === prefix) return info.machineCode;
    }
    let hostMatch: MachineCode | null = null;
    for (const info of this.machinesByCode.values()) {
      if (info.host.length > 0 && info.host === prefix) {
        if (hostMatch !== null) return null;
        hostMatch = info.machineCode;
      }
    }
    return hostMatch;
  }

  extractParentLabels(terminal: HerdrTerminal, ownerMachineCode: MachineCode): TerminalParentLabels {
    return {
      parentTerminalId: resolveParentTerminalId({
        rawParent: terminal.parent,
        ownerMachineCode,
        resolvePrefixMachineCode: (prefix) => this.resolveMachineCodeForParentPrefix(prefix),
      }),
      // Terminals started by `orca` carry only `orca.role`; hand-started ones carry `role`.
      roleLabel:
        extractTerminalLabel(terminal.labels, "role") ?? extractTerminalLabel(terminal.labels, "orca.role"),
      groupLabel: extractTerminalLabel(terminal.labels, "group"),
    };
  }

  getByCode(code: MachineCode): MachineRuntimeInfo | undefined {
    return this.machinesByCode.get(code);
  }

  list(): readonly MachineRuntimeInfo[] {
    return [...this.machinesByCode.values()];
  }
}

export function loadActiveCrashEntries(
  store: StoragePort,
  nowIso: string,
  remoteProjectAliases?: ReadonlyMap<RemoteRepoProjectId, RemoteProjectAliasTarget>,
  localMachineLabel = DEFAULT_LOCAL_MACHINE_FALLBACK_NAME,
): readonly { readonly agentId: AgentId; readonly entry: PublishedEntry }[] {
  const storedNames = new Map(store.listMachines().map((m) => [m.machineCode, m.lastHcName.trim()]));
  const restored: { readonly agentId: AgentId; readonly entry: PublishedEntry }[] = [];
  for (const record of store.listAgentRecords()) {
    if (record.crashExpiresAt === null || record.crashExpiresAt <= nowIso) {
      continue;
    }
    const project = buildRestoredProject(record, remoteProjectAliases);
    if (project === null) continue;
    const rawRemote = storedNames.get(record.machineCode) ?? "";
    const machineLabel = record.machineCode === LOCAL_MACHINE_CODE
      ? localMachineLabel
      : rawRemote.length > 0 && !isInternalMachineCodeLabel(rawRemote) ? rawRemote : null;
    const summary: AgentSummary = {
      id: record.agentId, terminalId: record.terminalId, machineCode: record.machineCode, machineLabel,
      projectId: project.id, ...displayNameFields(restoredDisplayParts(record)),
      parentTerminalId: null, roleLabel: null, groupLabel: null, provider: record.provider,
      status: retainedExitStatus(record), waitingKind: null, statusSince: record.crashedAt ?? record.updatedAt,
      activity: null, turnSeq: record.readUpToTurn,
    };
    restored.push({ agentId: record.agentId, entry: { summary, project } });
  }
  return restored;
}

export function withAgentMachineReachability(
  summary: AgentSummary,
  machineConnected: boolean,
  activity: string | null,
): AgentSummary {
  const reachability = machineReachabilityField({
    machineCode: summary.machineCode,
    machineConnected,
  });
  if (summary.machineReachable === reachability.machineReachable) {
    return summary;
  }
  const base = {
    id: summary.id,
    terminalId: summary.terminalId,
    machineCode: summary.machineCode,
    machineLabel: summary.machineLabel,
    projectId: summary.projectId,
    name: summary.name,
    ...(summary.customName !== undefined ? { customName: summary.customName } : {}),
    ...(summary.defaultFolderName !== undefined
      ? { defaultFolderName: summary.defaultFolderName }
      : {}),
    ...(summary.pinnedAt !== undefined ? { pinnedAt: summary.pinnedAt } : {}),
    ...(summary.sameVendorReview !== undefined
      ? { sameVendorReview: summary.sameVendorReview }
      : {}),
    parentTerminalId: summary.parentTerminalId,
    roleLabel: summary.roleLabel,
    groupLabel: summary.groupLabel,
    provider: summary.provider,
    statusSince: summary.statusSince,
    activity,
    turnSeq: summary.turnSeq,
    ...(summary.conversationSeq !== undefined
      ? { conversationSeq: summary.conversationSeq }
      : {}),
    ...(summary.lastActivityAt !== undefined
      ? { lastActivityAt: summary.lastActivityAt }
      : {}),
    ...(summary.waitingOn !== undefined ? { waitingOn: summary.waitingOn } : {}),
    ...(summary.anomaly !== undefined ? { anomaly: summary.anomaly } : {}),
    ...(summary.instanceKey !== undefined ? { instanceKey: summary.instanceKey } : {}),
    ...reachability,
  };
  return summary.status === "waiting"
    ? { ...base, status: "waiting", waitingKind: summary.waitingKind }
    : { ...base, status: summary.status, waitingKind: null };
}
