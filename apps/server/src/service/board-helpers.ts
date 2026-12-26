import {
  AgentIdSchema,
  LOCAL_MACHINE_CODE,
  TerminalIdSchema,
  type AgentId,
  type AgentSummary,
  type Identity,
  type MachineCode,
  type PlainTerminalSummary,
  type ProjectGroup,
  type ProjectSummary,
  type TerminalId,
} from "@orca-board/contract";
import {
  HerdrFinishedEventDataSchema,
  HerdrForegroundSchema,
  HerdrLabelsEventDataSchema,
  HerdrSizeEventDataSchema,
  HerdrStatusEventDataSchema,
  HerdrTerminalSchema,
  HerdrTitleEventDataSchema,
  HerdrTurnEventDataSchema,
  type HerdrFactEvent,
  type HerdrTerminal,
} from "../adapters/herdr-types.ts";

export interface TerminalParentLabels {
  readonly parentTerminalId: TerminalId | null;
  readonly roleLabel: string | null;
  readonly groupLabel: string | null;
}

export const HERDR_SEEN_LABEL = "herdr.seen";
export const ORCA_NAME_LABEL = "orca.name";
export const HERDR_WHERE_LABEL = "where";
export const ORCA_PURPOSE_LABEL = "orca.purpose";
export const HERDR_PURPOSE_LABEL = "purpose";
const NON_NEGATIVE_INT_RE = /^[0-9]+$/u;

/** Parses `herdr.seen` as a safe non-negative integer; missing or invalid values return null. */
export function parseHerdrSeenLabel(
  labels: Readonly<Record<string, string>>,
): number | null {
  const raw = labels[HERDR_SEEN_LABEL];
  if (raw === undefined || !NON_NEGATIVE_INT_RE.test(raw)) {
    return null;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export interface ParsedTerminalAddress {
  readonly hcMachineName: string | null;
  readonly rawLocalId: string;
}

export function parseHerdrAddress(address: string): ParsedTerminalAddress {
  const slashIdx = address.indexOf("/");
  if (slashIdx <= 0) {
    return { hcMachineName: null, rawLocalId: address };
  }
  return {
    hcMachineName: address.slice(0, slashIdx),
    rawLocalId: address.slice(slashIdx + 1),
  };
}

export function buildScopedIds(
  machineCode: MachineCode,
  rawLocalId: string,
): { readonly agentId: AgentId; readonly terminalId: TerminalId } {
  const safeLocal = rawLocalId.replace(/[^A-Za-z0-9._:-]/gu, "_").slice(0, 128);
  const normalized = safeLocal.length > 0 ? safeLocal : "t0";
  const scoped = `${machineCode}:${normalized}`;
  return {
    agentId: AgentIdSchema.parse(scoped),
    terminalId: TerminalIdSchema.parse(scoped),
  };
}

export function isLocalMachineCode(code: MachineCode): boolean {
  return code === LOCAL_MACHINE_CODE;
}

const IMMEDIATE_EVENT_TYPES: ReadonlySet<string> = new Set([
  "created",
  "restarted",
  "lost",
]);

export function shouldDeferDuringStatusClear(
  eventType: string,
  updated: HerdrTerminal,
): boolean {
  return (
    updated.state === "live" &&
    updated.status === null &&
    !IMMEDIATE_EVENT_TYPES.has(eventType)
  );
}

function applyStatusPatch(existing: HerdrTerminal, data: unknown): HerdrTerminal {
  const parsed = HerdrStatusEventDataSchema.safeParse(data);
  if (!parsed.success) return existing;
  const nextStatus = parsed.data.status ?? null;
  // herdr-core emits status(done) 0-1ms before turn(turn+1) when leaving working.
  // Advance effective turn immediately to avoid a transient false idle frame.
  const leavingWorkingToDone =
    existing.status?.state === "working" && nextStatus?.state === "done";
  const nextTurn = leavingWorkingToDone ? existing.turn + 1 : existing.turn;
  const rest: HerdrTerminal = { ...existing };
  delete rest.records;
  return {
    ...rest,
    turn: nextTurn,
    status: nextStatus,
    ...(parsed.data.records !== undefined ? { records: parsed.data.records } : {}),
    reported: parsed.data.reported ?? existing.reported,
    status_ms: parsed.data.status_ms ?? existing.status_ms,
  };
}

function applyLabelsPatch(existing: HerdrTerminal, data: unknown): HerdrTerminal {
  const parsed = HerdrLabelsEventDataSchema.safeParse(data);
  if (!parsed.success) return existing;
  if (parsed.data.record !== undefined) {
    return {
      ...parsed.data.record,
      parent: parsed.data.record.parent ?? existing.parent,
    };
  }
  return { ...existing, labels: parsed.data.labels };
}

function applyForegroundPatch(existing: HerdrTerminal, data: unknown): HerdrTerminal {
  if (data === null) return { ...existing, foreground: null };
  const parsed = HerdrForegroundSchema.safeParse(data);
  return parsed.success ? { ...existing, foreground: parsed.data } : existing;
}

function applyFinishPatch(
  existing: HerdrTerminal,
  data: unknown,
  isFinished: boolean,
): HerdrTerminal {
  const parsed = HerdrFinishedEventDataSchema.safeParse(data);
  if (!parsed.success) return existing;
  return {
    ...existing,
    state: isFinished ? "finished" : existing.state,
    reason: parsed.data.reason !== undefined ? parsed.data.reason : existing.reason,
    exit_code: parsed.data.exit_code !== undefined ? parsed.data.exit_code : existing.exit_code,
    signal: parsed.data.signal !== undefined ? parsed.data.signal : existing.signal,
    finished_ms: parsed.data.finished_ms !== undefined ? parsed.data.finished_ms : existing.finished_ms,
    status: isFinished ? null : existing.status,
    foreground: isFinished ? null : existing.foreground,
  };
}

export function applyFactEventToTerminal(
  existing: HerdrTerminal | undefined,
  event: HerdrFactEvent,
): HerdrTerminal | null {
  if (event.type === "created" || event.type === "restarted") {
    const parsed = HerdrTerminalSchema.safeParse(event.data);
    return parsed.success ? parsed.data : (existing ?? null);
  }
  if (existing === undefined) {
    return null;
  }
  switch (event.type) {
    case "status":
      return applyStatusPatch(existing, event.data);
    case "turn": {
      const parsed = HerdrTurnEventDataSchema.safeParse(event.data);
      return parsed.success ? { ...existing, turn: parsed.data.turn } : existing;
    }
    case "title": {
      const parsed = HerdrTitleEventDataSchema.safeParse(event.data);
      return parsed.success ? { ...existing, title: parsed.data.title } : existing;
    }
    case "size": {
      const parsed = HerdrSizeEventDataSchema.safeParse(event.data);
      return parsed.success
        ? { ...existing, cols: parsed.data.cols, rows: parsed.data.rows }
        : existing;
    }
    case "labels":
      return applyLabelsPatch(existing, event.data);
    case "foreground":
      return applyForegroundPatch(existing, event.data);
    case "finished":
      return applyFinishPatch(existing, event.data, true);
    case "lost":
      return applyFinishPatch(existing, event.data, false);
    default:
      return existing;
  }
}

export function durableSummaryEquals(
  a: AgentSummary,
  b: AgentSummary,
): boolean {
  return (
    a.id === b.id &&
    a.terminalId === b.terminalId &&
    a.machineCode === b.machineCode &&
    a.machineLabel === b.machineLabel &&
    a.projectId === b.projectId &&
    a.name === b.name &&
    (a.customName ?? null) === (b.customName ?? null) &&
    (a.defaultFolderName ?? null) === (b.defaultFolderName ?? null) &&
    (a.pinnedAt ?? null) === (b.pinnedAt ?? null) &&
    (a.sameVendorReview ?? false) === (b.sameVendorReview ?? false) &&
    a.parentTerminalId === b.parentTerminalId &&
    a.roleLabel === b.roleLabel &&
    a.groupLabel === b.groupLabel &&
    a.provider === b.provider &&
    a.status === b.status &&
    a.waitingKind === b.waitingKind &&
    a.statusSince === b.statusSince &&
    a.turnSeq === b.turnSeq &&
    (a.instanceKey ?? null) === (b.instanceKey ?? null) &&
    a.machineReachable === b.machineReachable
  );
}

export function projectSummaryEquals(
  a: ProjectSummary,
  b: ProjectSummary,
): boolean {
  return (
    a.kind === b.kind &&
    a.id === b.id &&
    a.machineCode === b.machineCode &&
    a.name === b.name
  );
}

export function plainTerminalSummaryEquals(
  a: PlainTerminalSummary,
  b: PlainTerminalSummary,
): boolean {
  return (
    a.id === b.id &&
    a.machineCode === b.machineCode &&
    a.machineLabel === b.machineLabel &&
    a.projectId === b.projectId &&
    a.name === b.name &&
    (a.pinnedAt ?? null) === (b.pinnedAt ?? null) &&
    (a.sameVendorReview ?? false) === (b.sameVendorReview ?? false) &&
    a.parentTerminalId === b.parentTerminalId &&
    a.roleLabel === b.roleLabel &&
    a.groupLabel === b.groupLabel &&
    a.title === b.title &&
    a.command === b.command &&
    a.startedAt === b.startedAt &&
    a.machineReachable === b.machineReachable
  );
}

function redactForNonOwner(agent: AgentSummary): AgentSummary {
  return {
    ...agent,
    machineLabel: null,
    activity: null,
  };
}

export function filterProjectGroupsForIdentity(
  groups: readonly ProjectGroup[],
  identity: Identity,
): ProjectGroup[] {
  if (identity.kind === "owner") {
    return [...groups];
  }
  const filtered: ProjectGroup[] = [];
  for (const group of groups) {
    if (identity.kind === "role" && group.id !== identity.projectId) {
      continue;
    }
    const matchingAgents =
      identity.kind === "standalone_agent"
        ? group.agents
            .filter((agent) => agent.id === identity.agentId)
            .map(redactForNonOwner)
        : group.agents.map(redactForNonOwner);
    if (matchingAgents.length === 0) {
      continue;
    }
    if (group.kind === "remote_repo") {
      filtered.push({
        kind: "remote_repo",
        id: group.id,
        machineCode: null,
        name: group.name,
        agents: matchingAgents,
      });
    } else if (group.kind === "other") {
      filtered.push({
        kind: "other",
        id: group.id,
        machineCode: null,
        name: group.name,
        agents: matchingAgents,
      });
    } else if (group.kind === "resolving") {
      filtered.push({
        kind: "resolving",
        id: group.id,
        machineCode: null,
        name: group.name,
        agents: matchingAgents,
      });
    } else {
      filtered.push({
        kind: "local",
        id: group.id,
        machineCode: group.machineCode,
        name: group.name,
        agents: matchingAgents,
      });
    }
  }
  return filtered;
}
