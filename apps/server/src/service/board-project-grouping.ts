import {
  AgentIdSchema,
  OTHER_PROJECT_SUMMARY,
  RESOLVING_PROJECT_SUMMARY,
  extractMachineCode,
  isOrcaWorkGroupLabel,
  isProjectCompatibleWithMachine,
  type AgentId,
  type AgentSummary,
  type MachineCode,
  type ProjectSummary,
  type RemoteProjectAliasTarget,
  type RemoteRepoProjectId,
  type TerminalId,
} from "@orca-board/contract";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import { displayNameFields, persistedDisplayName } from "./agent-display-name.ts";
import { projectSummaryEquals } from "./board-helpers.ts";
import type { PublishedEntry } from "./board-machine-registry.ts";
import { KnownProjects, type ProjectLabel } from "./board-project-labels.ts";
import type { BoardEventBus } from "./event-bus.ts";
import type { PlainTerminalRegistry } from "./plain-terminal-registry.ts";
import type { AgentDisplayParts } from "./status-calculator.ts";

const ORCA_GROUP_KEY_PREFIX = "orca:";

function buildGroupKey(
  terminalId: TerminalId,
  groupLabel: string | null,
): string | null {
  if (groupLabel === null || groupLabel.length === 0) return null;
  if (isOrcaWorkGroupLabel(groupLabel)) {
    return `${ORCA_GROUP_KEY_PREFIX}${groupLabel}`;
  }
  const colonIdx = terminalId.indexOf(":");
  const machineCode = colonIdx > 0 ? terminalId.slice(0, colonIdx) : "";
  return `${machineCode}:${groupLabel}`;
}

function countCandidateProjects(
  members: ReadonlySet<TerminalId>,
  ownProjects: ReadonlyMap<TerminalId, ProjectSummary>,
  remoteRepoOnly: boolean,
): Map<string, { readonly project: ProjectSummary; count: number }> {
  const counts = new Map<string, { readonly project: ProjectSummary; count: number }>();
  for (const tid of members) {
    const own = ownProjects.get(tid);
    if (own === undefined || own.kind === "other" || own.kind === "resolving") continue;
    if (remoteRepoOnly && own.kind !== "remote_repo") continue;
    const existing = counts.get(own.id);
    if (existing === undefined) {
      counts.set(own.id, { project: own, count: 1 });
    } else {
      existing.count += 1;
    }
  }
  return counts;
}

function pickBestProject(
  counts: ReadonlyMap<string, { readonly project: ProjectSummary; readonly count: number }>,
): ProjectSummary | null {
  let best: { readonly project: ProjectSummary; readonly count: number } | undefined;
  for (const entry of counts.values()) {
    if (
      best === undefined ||
      entry.count > best.count ||
      (entry.count === best.count && entry.project.id < best.project.id)
    ) {
      best = entry;
    }
  }
  return best?.project ?? null;
}

function pickGroupProject(
  members: ReadonlySet<TerminalId>,
  ownProjects: ReadonlyMap<TerminalId, ProjectSummary>,
  preferRemoteRepo: boolean,
  lastProject: ProjectSummary | undefined,
): ProjectSummary | null {
  if (preferRemoteRepo) {
    const remoteWinner = pickBestProject(countCandidateProjects(members, ownProjects, true));
    if (remoteWinner !== null) return remoteWinner;
    // Once an orca group has resolved to a remote_repo, local fallbacks must not overwrite it.
    if (lastProject?.kind === "remote_repo") return lastProject;
  }
  return pickBestProject(countCandidateProjects(members, ownProjects, false)) ?? lastProject ?? null;
}

function lookupMemberGroupProject(
  terminalId: TerminalId,
  groupKeys: ReadonlyMap<TerminalId, string | null> | undefined,
  groupProjects: ReadonlyMap<string, ProjectSummary> | undefined,
): ProjectSummary | undefined {
  const key = groupKeys?.get(terminalId) ?? null;
  return key !== null ? groupProjects?.get(key) : undefined;
}

function compatibleProjectForMachine(
  project: ProjectSummary | undefined,
  machineCode: string,
): ProjectSummary | null {
  if (project === undefined) return null;
  return isProjectCompatibleWithMachine(project.id, machineCode) ? project : null;
}

export function resolveEffectiveProject(params: {
  readonly terminalId: TerminalId;
  readonly ownProjects: ReadonlyMap<TerminalId, ProjectSummary>;
  readonly parentTerminalIds: ReadonlyMap<TerminalId, TerminalId | null>;
  readonly groupKeys?: ReadonlyMap<TerminalId, string | null>;
  readonly groupProjects?: ReadonlyMap<string, ProjectSummary>;
}): ProjectSummary {
  const terminalMachineCode = extractMachineCode(params.terminalId);
  const visited = new Set<TerminalId>();
  let current: TerminalId | null = params.terminalId;
  while (current !== null) {
    if (visited.has(current)) return OTHER_PROJECT_SUMMARY;
    visited.add(current);
    const own = params.ownProjects.get(current);
    if (own === undefined) return OTHER_PROJECT_SUMMARY;
    const groupProject = compatibleProjectForMachine(
      lookupMemberGroupProject(current, params.groupKeys, params.groupProjects),
      terminalMachineCode,
    );
    if (groupProject !== null) return groupProject;
    if (own.kind === "resolving") return RESOLVING_PROJECT_SUMMARY;
    const compatibleOwn =
      own.kind !== "other" ? compatibleProjectForMachine(own, terminalMachineCode) : null;
    if (compatibleOwn !== null) return compatibleOwn;
    current = params.parentTerminalIds.get(current) ?? null;
  }
  return OTHER_PROJECT_SUMMARY;
}

export class ProjectLineageTracker {
  readonly ownProjects = new Map<TerminalId, ProjectSummary>();
  readonly parentIds = new Map<TerminalId, TerminalId | null>();
  readonly groupKeys = new Map<TerminalId, string | null>();
  readonly groupProjects = new Map<string, ProjectSummary>();
  private readonly groupMembers = new Map<string, Set<TerminalId>>();
  private readonly lastGroupProjects = new Map<string, ProjectSummary>();
  private readonly projectLabels = new Map<TerminalId, ProjectLabel | null>();
  private readonly knownProjects: KnownProjects;

  constructor(remoteAliases?: ReadonlyMap<RemoteRepoProjectId, RemoteProjectAliasTarget>) {
    this.knownProjects = new KnownProjects(remoteAliases);
  }

  /** Makes a project matchable by labels before any terminal in it is seen (records kept across a restart). */
  rememberProject(project: ProjectSummary): void {
    this.knownProjects.remember(project);
  }

  private recomputeGroup(groupKey: string): void {
    const members = this.groupMembers.get(groupKey);
    if (members === undefined || members.size === 0) {
      this.groupMembers.delete(groupKey);
      this.lastGroupProjects.delete(groupKey);
      this.groupProjects.delete(groupKey);
      return;
    }
    const winner = pickGroupProject(
      members,
      this.ownProjects,
      groupKey.startsWith(ORCA_GROUP_KEY_PREFIX),
      this.lastGroupProjects.get(groupKey),
    );
    if (winner !== null) {
      this.lastGroupProjects.set(groupKey, winner);
      this.groupProjects.set(groupKey, winner);
      return;
    }
    this.groupProjects.delete(groupKey);
  }

  set(
    terminalId: TerminalId,
    ownProject: ProjectSummary,
    parentId: TerminalId | null,
    groupLabel: string | null = null,
    projectLabel: ProjectLabel | null = null,
  ): void {
    const prevGroupKey = this.groupKeys.get(terminalId) ?? null;
    const nextGroupKey = buildGroupKey(terminalId, groupLabel);
    this.ownProjects.set(terminalId, ownProject);
    this.parentIds.set(terminalId, parentId);
    this.groupKeys.set(terminalId, nextGroupKey);
    this.projectLabels.set(terminalId, projectLabel);
    this.knownProjects.remember(ownProject);
    if (prevGroupKey !== null && prevGroupKey !== nextGroupKey) {
      this.groupMembers.get(prevGroupKey)?.delete(terminalId);
      this.recomputeGroup(prevGroupKey);
    }
    if (nextGroupKey !== null) {
      let members = this.groupMembers.get(nextGroupKey);
      if (members === undefined) {
        members = new Set<TerminalId>();
        this.groupMembers.set(nextGroupKey, members);
      }
      members.add(terminalId);
      this.recomputeGroup(nextGroupKey);
    }
  }

  delete(terminalId: TerminalId): void {
    const prevGroupKey = this.groupKeys.get(terminalId) ?? null;
    this.ownProjects.delete(terminalId);
    this.parentIds.delete(terminalId);
    this.groupKeys.delete(terminalId);
    this.projectLabels.delete(terminalId);
    if (prevGroupKey !== null) {
      this.groupMembers.get(prevGroupKey)?.delete(terminalId);
      this.recomputeGroup(prevGroupKey);
    }
  }

  deleteForMachine(machineCode: MachineCode): void {
    const prefix = `${machineCode}:`;
    for (const tid of [...this.ownProjects.keys()]) {
      if (tid.startsWith(prefix)) this.delete(tid);
    }
  }

  /** The labelled project first; without a usable label, the group vote, own folder and parents decide. */
  resolve(terminalId: TerminalId): ProjectSummary {
    const labelled = this.knownProjects.match(
      this.projectLabels.get(terminalId) ?? null,
      extractMachineCode(terminalId),
    );
    if (labelled.kind === "matched") return labelled.project;
    const inherited = resolveEffectiveProject({
      terminalId,
      ownProjects: this.ownProjects,
      parentTerminalIds: this.parentIds,
      groupKeys: this.groupKeys,
      groupProjects: this.groupProjects,
    });
    return labelled.kind === "unresolved" && inherited.kind === "other" ? RESOLVING_PROJECT_SUMMARY : inherited;
  }
}

export interface ReconcileOtherProjectsParams {
  readonly excludeTerminalId?: TerminalId;
  readonly lineage: Pick<ProjectLineageTracker, "ownProjects" | "resolve">;
  /** Display name of a live agent under `projectName`; null when its terminal is gone (restored crash). */
  readonly displayPartsOf: (agentId: AgentId, projectName: string) => AgentDisplayParts | null;
  readonly publishedByAgentId: ReadonlyMap<AgentId, PublishedEntry>;
  readonly activitiesByAgentId: ReadonlyMap<AgentId, string | null>;
  readonly plainTerminals: PlainTerminalRegistry;
  readonly projectsById: Map<string, ProjectSummary>;
  readonly store: StoragePort;
  readonly eventBus: BoardEventBus;
  readonly nowIso: string;
  readonly publishAgent: (
    summary: AgentSummary,
    project: ProjectSummary,
    activity: string | null,
  ) => void;
}

function withDisplayParts(summary: AgentSummary, parts: AgentDisplayParts | null): AgentSummary {
  if (parts === null) return summary;
  const next = { ...summary };
  delete next.customName;
  delete next.defaultFolderName;
  return { ...next, ...displayNameFields(parts) };
}

function applyResolvedProjectChange(
  terminalId: TerminalId,
  nextProject: ProjectSummary,
  params: ReconcileOtherProjectsParams,
): void {
  const agentId = AgentIdSchema.parse(terminalId);
  const agentEntry = params.publishedByAgentId.get(agentId);
  if (agentEntry !== undefined) {
    if (projectSummaryEquals(agentEntry.project, nextProject)) return;
    const persistedProjectFields =
      nextProject.kind === "resolving"
        ? {}
        : {
            lastProjectId: nextProject.id,
            lastProjectKind: nextProject.kind,
            lastProjectName: nextProject.name,
          };
    const displayParts = params.displayPartsOf(agentId, nextProject.name);
    params.store.upsertAgentRecord({
      agentId,
      terminalId,
      machineCode: agentEntry.summary.machineCode,
      provider: agentEntry.summary.provider,
      ...persistedProjectFields,
      ...(displayParts !== null ? { lastName: persistedDisplayName(displayParts) } : {}),
      updatedAt: params.nowIso,
    });
    params.publishAgent(
      withDisplayParts({ ...agentEntry.summary, projectId: nextProject.id }, displayParts),
      nextProject,
      params.activitiesByAgentId.get(agentId) ?? null,
    );
    return;
  }
  const plainEntry = params.plainTerminals.get(terminalId);
  if (plainEntry !== undefined && !projectSummaryEquals(plainEntry.project, nextProject)) {
    params.projectsById.set(nextProject.id, nextProject);
    params.plainTerminals.publishIfChanged(
      { ...plainEntry.summary, projectId: nextProject.id },
      nextProject,
      params.eventBus,
      params.nowIso,
    );
  }
}

export function reconcileOtherProjectTerminals(params: ReconcileOtherProjectsParams): void {
  for (const terminalId of params.lineage.ownProjects.keys()) {
    if (terminalId === params.excludeTerminalId) continue;
    applyResolvedProjectChange(terminalId, params.lineage.resolve(terminalId), params);
  }
}
