import type { ProjectOverridesTable } from "@orca-board/contract";
import {
  SectionNormalizeError,
  locateIssueSource,
  type EnvRoleOverrideEntry,
  type MergedFieldOrigin,
  type OrchestrationPathLookup,
} from "./orchestration-merge.ts";
import { mergeConfigRecords } from "./toml-merge.ts";

export interface OrchestrationFieldOrigin {
  readonly source: string;
  readonly line: number | null;
  readonly path: string;
}

const MERGE_FIELD_RANGES: Readonly<Record<string, string>> = {
  "merge.default_wait_minutes": "1..1440",
  "merge.poll_interval_seconds": "1..600",
  "merge.github_retry_attempts": "1..20",
  "merge.github_retry_backoff_seconds": "1..120",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function formatMergeRangeHint(pathText: string): string {
  const range = MERGE_FIELD_RANGES[pathText];
  if (range !== undefined) {
    return `Set ${pathText} to an integer within ${range}.`;
  }
  return "Check that the [merge] setting is a positive integer within the allowed range (default_wait_minutes: 1..1440, poll_interval_seconds: 1..600, github_retry_attempts: 1..20, github_retry_backoff_seconds: 1..120).";
}

export function mergeSingleTableSection(
  sectionName: string,
  baseRaw: unknown,
  overrideRaw: unknown,
): {
  readonly row: Record<string, unknown>;
  readonly fieldOrigins: ReadonlyMap<string, MergedFieldOrigin>;
} {
  if (
    (baseRaw !== undefined && !isPlainObject(baseRaw)) ||
    (overrideRaw !== undefined && !isPlainObject(overrideRaw))
  ) {
    throw new SectionNormalizeError(
      `Invalid ${sectionName} section: expected a table`,
      [sectionName],
    );
  }
  const baseRow = baseRaw ?? {};
  const overrideRow = overrideRaw ?? {};
  const fieldOrigins = new Map<string, MergedFieldOrigin>();
  for (const key of Object.keys(baseRow)) {
    fieldOrigins.set(`${sectionName}.${key}`, {
      layer: "defaults",
      arrayIndex: null,
    });
  }
  for (const key of Object.keys(overrideRow)) {
    fieldOrigins.set(`${sectionName}.${key}`, {
      layer: "override",
      arrayIndex: null,
    });
  }
  return { row: mergeConfigRecords(baseRow, overrideRow), fieldOrigins };
}

export function buildProjectMergeMethodOrigins(
  projectOverrides: ProjectOverridesTable,
  lookup: OrchestrationPathLookup,
): Readonly<Record<string, OrchestrationFieldOrigin>> {
  const origins: Record<string, OrchestrationFieldOrigin> = {};
  for (const entry of projectOverrides) {
    if (entry.mergeMethod === undefined) continue;
    const tomlPath = ["projects", entry.id, "merge_method"];
    const loc = locateIssueSource(tomlPath, lookup);
    origins[entry.id] = {
      source: loc.source,
      line: loc.line,
      path: tomlPath.join("."),
    };
  }
  return origins;
}

function collectOrigins(
  sections: readonly ReadonlyMap<string, MergedFieldOrigin>[],
): Map<string, MergedFieldOrigin> {
  const merged = new Map<string, MergedFieldOrigin>();
  for (const map of sections) {
    for (const [key, origin] of map) merged.set(key, origin);
  }
  return merged;
}

export function buildOrchestrationLookup(params: {
  readonly rolesIds: readonly string[];
  readonly programIds: readonly string[];
  readonly workflowIds: readonly string[];
  readonly projectIds: readonly string[];
  readonly mainAheadIds: readonly string[];
  readonly fieldOriginMaps: readonly ReadonlyMap<string, MergedFieldOrigin>[];
  readonly rowOriginMaps: readonly ReadonlyMap<string, MergedFieldOrigin>[];
  readonly envOverrides: readonly EnvRoleOverrideEntry[];
  readonly override: { readonly source: string | null; readonly text: string | null };
  readonly defaultsText: string;
}): OrchestrationPathLookup {
  return {
    idsBySection: {
      roles: params.rolesIds,
      aiPrograms: params.programIds,
      workflow: params.workflowIds,
      projectOverrides: params.projectIds,
      mainAhead: params.mainAheadIds,
    },
    fieldOrigins: collectOrigins(params.fieldOriginMaps),
    rowOrigins: collectOrigins(params.rowOriginMaps),
    envOverrides: params.envOverrides,
    overrideSource: params.override.source,
    overrideToml: params.override.text,
    defaultsToml: params.defaultsText,
  };
}
