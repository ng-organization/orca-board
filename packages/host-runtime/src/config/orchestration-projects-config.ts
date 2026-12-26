import type { ProjectOverridesTable } from "@orca-board/contract";
import type { z } from "zod";
import {
  SectionNormalizeError,
  locateIssueSource,
  rowOriginKey,
  type EnvRoleOverrideEntry,
  type MergedFieldOrigin,
  type OrchestrationPathLookup,
} from "./orchestration-merge.ts";
import { mergeConfigRecords } from "./toml-merge.ts";
import { normalizeClaimPaths } from "../work-groups/file-claims.ts";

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

const FALLBACK_FIELDS_HINT =
  "A fallback may only set order, when, invocation, ai_program, model, effort, account_alias, account_selection_strategy, allow_borrow_expiring and machine; other settings belong to the role.";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatMergeRangeHint(pathText: string): string {
  const range = MERGE_FIELD_RANGES[pathText];
  if (range !== undefined) {
    return `Set ${pathText} to an integer within ${range}.`;
  }
  return "Check that the [merge] setting is a positive integer within the allowed range (default_wait_minutes: 1..1440, poll_interval_seconds: 1..600, github_retry_attempts: 1..20, github_retry_backoff_seconds: 1..120).";
}

/** Hint carried by the contract issue itself, or the allowed field list for an unknown fallback key. */
function findSpecificHint(issue: z.core.$ZodIssue, pathText: string): string | null {
  const ownHint: unknown = issue.code === "custom" ? issue.params?.["hint"] : undefined;
  if (typeof ownHint === "string") return ownHint;
  return issue.code === "unrecognized_keys" && /^roles\.[^.]+\.fallbacks\./u.test(pathText) ? FALLBACK_FIELDS_HINT : null;
}

export function formatOrchestrationIssueHint(issue: z.core.$ZodIssue, pathText: string): string {
  const specificHint = findSpecificHint(issue, pathText);
  if (specificHint !== null) return specificHint;
  if (pathText.endsWith(".machine")) {
    return issue.message.includes("cannot be pinned to remote machine")
      ? 'Keep liaison and layer 1 roles with can_spawn_children = true pinned to machine = "m1".'
      : 'Set machine to "m1" or a valid herdr-core machine identifier.';
  }
  if (pathText.endsWith(".model")) return "Specify a fixed model id instead of an empty string or floating alias (e.g. latest/auto/default/*-latest/opus).";
  if (pathText.endsWith(".account_alias")) return "Use a non-empty semantic account alias or a unique array of up to 32 aliases (gemini_app roles support at most 1 alias).";
  if (pathText.endsWith(".account_ref")) return 'Provide a non-empty account_ref without whitespace or control characters (or omit it when adapter = "default").';
  if (pathText.endsWith(".extra_args")) return 'Remove forbidden flags such as "--" (all adapters) or "--strategy" (agy_swap) from extra_args.';
  if (pathText.endsWith(".ai_program")) return "Ensure ai_program matches an id defined under [ai_programs.<id>].";
  if (/^projects\..+\.generated_files(?:\.|$)/u.test(pathText)) {
    return 'Write generated_files as [{ path = "<repo file or folder>", command = "<command that writes it again>" }]; no wildcards, absolute paths or "..".';
  }
  if (pathText.endsWith(".merge_method")) return "Set merge_method to one of: rebase, squash, merge.";
  if (/^account_bindings\.\d+$/u.test(pathText) && issue.message.includes("duplicate")) {
    return "Remove the duplicate (machine_id, account_alias) binding so each machine and alias pair is declared once.";
  }
  if (issue.code === "unrecognized_keys") return `Remove unknown keys (${issue.keys.join(", ")}) or check field spelling.`;
  if (pathText.startsWith("merge.")) return formatMergeRangeHint(pathText);
  return "Check the expected field type and constraints against orchestration-tables.toml.";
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
    fieldOrigins.set(rowOriginKey(sectionName, key), {
      layer: "defaults",
      arrayIndex: null,
    });
  }
  for (const key of Object.keys(overrideRow)) {
    fieldOrigins.set(rowOriginKey(sectionName, key), {
      layer: "override",
      arrayIndex: null,
    });
  }
  return { row: mergeConfigRecords(baseRow, overrideRow), fieldOrigins };
}

/** Holds every `generated_files` path to the rules of a ticket's file claim and returns it in the same spelling. */
export function normalizeGeneratedFiles(projects: ProjectOverridesTable): {
  readonly projects: ProjectOverridesTable;
  readonly issues: readonly z.core.$ZodIssue[];
} {
  const issues: z.core.$ZodIssue[] = [];
  const normalized = projects.map((project, i) => {
    if (project.generatedFiles === undefined) return project;
    const generatedFiles = project.generatedFiles.map((file, j) => {
      const result = normalizeClaimPaths([file.path]);
      if (result.ok) return { ...file, path: result.paths[0] ?? file.path };
      const reason = result.rejected[0]?.reason ?? "empty";
      const message = `generated file path "${file.path}" is not allowed: ${reason}`;
      issues.push({ code: "custom", path: ["projectOverrides", i, "generatedFiles", j, "path"], message });
      return file;
    });
    return { ...project, generatedFiles };
  });
  return { projects: normalized, issues };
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
  readonly fallbackIdsByRole: Readonly<Record<string, readonly string[]>>;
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
    fallbackIdsByRole: params.fallbackIdsByRole,
    fieldOrigins: collectOrigins(params.fieldOriginMaps),
    rowOrigins: collectOrigins(params.rowOriginMaps),
    envOverrides: params.envOverrides,
    overrideSource: params.override.source,
    overrideToml: params.override.text,
    defaultsToml: params.defaultsText,
  };
}
