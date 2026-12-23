import {
  AgentIdSchema,
  type AgentId,
  type AgentSummary,
  type ProjectSummary,
  type TerminalId,
} from "@orca-board/contract";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import { displayNameFields, persistedDisplayName } from "./agent-display-name.ts";
import { projectSummaryEquals } from "./board-helpers.ts";
import type { PublishedEntry } from "./board-machine-registry.ts";
import type { ProjectLineageTracker } from "./board-project-grouping.ts";
import type { BoardEventBus } from "./event-bus.ts";
import type { PlainTerminalRegistry } from "./plain-terminal-registry.ts";
import type { AgentDisplayParts } from "./status-calculator.ts";

interface ReconcileOtherProjectsParams {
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

/** Publishes every terminal whose project changed because of another terminal, with its name redone to match. */
export function reconcileOtherProjectTerminals(params: ReconcileOtherProjectsParams): void {
  for (const terminalId of params.lineage.ownProjects.keys()) {
    if (terminalId === params.excludeTerminalId) continue;
    applyResolvedProjectChange(terminalId, params.lineage.resolve(terminalId), params);
  }
}
