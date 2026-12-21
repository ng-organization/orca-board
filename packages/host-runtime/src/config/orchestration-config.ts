import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { AccountBindingTable, AiProgramTable, OrchestrationMergeConfig, ProjectOverridesTable, RoleTable, WorkflowTable } from "@orca-board/contract";
import { parse as parseToml, TomlError } from "smol-toml";
import type { z } from "zod";
import {
  locateAccountBindingIssueSource,
  normalizeAccountBindingsSection,
  type AccountBindingSourceContext,
} from "./account-bindings-config.ts";
import {
  SectionNormalizeError, applyRoleEnvOverrides, canonicalJson, convertKeysToCamel, convertRowKeysToCamel,
  locateIssueSource, mapIssuePathToTomlPath, mergeKeyedSection, mergeSingleTableSection, normalizeKeyedSection,
  type MergedFieldOrigin, type OrchestrationPathLookup,
} from "./orchestration-merge.ts";
import { findTomlPathLine, parseTomlKeyPath } from "./toml-merge.ts";

export const ORCHESTRATION_DEFAULTS_TOML_PATH = resolve(import.meta.dirname, "orchestration-tables.toml");
export const ORCHESTRATION_OVERRIDE_FILE_NAME = "orchestration.toml";
const ALLOWED_TOP_LEVEL_SECTIONS: ReadonlySet<string> = new Set(["roles", "ai_programs", "workflow", "account_bindings", "merge", "projects"]);

export interface OrchestrationFieldOrigin {
  readonly source: string;
  readonly line: number | null;
  readonly path: string;
}

export interface OrchestrationConfigIssue {
  readonly source: string;
  readonly line: number | null;
  readonly path: string;
  readonly message: string;
  readonly hint: string;
}

export class OrchestrationConfigError extends Error {
  readonly issues: readonly OrchestrationConfigIssue[];
  constructor(issues: readonly OrchestrationConfigIssue[]) {
    const summary = issues.map((issue) => {
      const loc = issue.line !== null ? `${issue.source}:${String(issue.line)}` : issue.source;
      const field = issue.path.length > 0 ? ` (${issue.path})` : "";
      return `${loc}${field}: ${issue.message}. Hint: ${issue.hint}`;
    }).join("\n");
    super(`Invalid orchestration configuration:\n${summary}`);
    this.name = "OrchestrationConfigError";
    this.issues = issues;
  }
}

export interface LoadOrchestrationConfigOptions {
  readonly localOverrideToml?: string;
  readonly localOverridePath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface LoadedOrchestrationConfig {
  readonly version: string;
  readonly roles: RoleTable;
  readonly aiPrograms: AiProgramTable;
  readonly workflow: WorkflowTable;
  readonly accountBindings: AccountBindingTable;
  readonly reportKinds: readonly ["done", "decide", "stuck"];
  readonly merge: OrchestrationMergeConfig;
  readonly projectOverrides: ProjectOverridesTable;
  readonly projectMergeMethodOrigins: Readonly<Record<string, OrchestrationFieldOrigin>>;
}

function readOptionalFile(filePath: string): string | null {
  const stat = statSync(filePath, { throwIfNoEntry: false });
  if (stat === undefined) return null;
  if (stat.isDirectory()) {
    throw new OrchestrationConfigError([{
      source: filePath, line: null, path: "",
      message: `Expected a TOML file, but "${filePath}" is a directory`,
      hint: "Pass the path to an orchestration TOML file instead of a directory.",
    }]);
  }
  return readFileSync(filePath, "utf8");
}

function parseTomlOrThrow(source: string, tomlText: string): Record<string, unknown> {
  try {
    return parseToml(tomlText);
  } catch (err: unknown) {
    if (err instanceof TomlError) {
      throw new OrchestrationConfigError([{
        source, line: err.line, path: "", message: err.message,
        hint: "Fix the TOML syntax error on the indicated line.",
      }]);
    }
    throw err;
  }
}

function findTopLevelKeyLine(tomlText: string, key: string): number | null {
  const lines = tomlText.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? "").trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      const inner = trimmed.replace(/^\[+/u, "").replace(/\]+$/u, "").trim();
      const firstSeg = parseTomlKeyPath(inner)?.[0];
      if (firstSeg === key) return i + 1;
    } else if (trimmed.includes("=")) {
      const assignKey = trimmed.slice(0, trimmed.indexOf("=")).trim();
      if (assignKey === key) return i + 1;
    }
  }
  return findTomlPathLine(tomlText, [key]);
}

function assertKnownTopLevelSections(doc: Readonly<Record<string, unknown>>, source: string, tomlText: string): void {
  const unknown = Object.keys(doc).filter((key) => !ALLOWED_TOP_LEVEL_SECTIONS.has(key));
  if (unknown.length === 0) return;
  throw new OrchestrationConfigError(unknown.map((key) => ({
    source, line: findTopLevelKeyLine(tomlText, key), path: key,
    message: `Unknown top-level section "${key}"`,
    hint: `Allowed sections are: ${[...ALLOWED_TOP_LEVEL_SECTIONS].join(", ")}.`,
  })));
}

function hintForIssue(issue: z.core.$ZodIssue, pathText: string): string {
  if (pathText.endsWith(".machine")) {
    return issue.message.includes("cannot be pinned to remote machine")
      ? 'Keep liaison and roles with can_spawn_children = true pinned to machine = "m1".'
      : 'Set machine to "m1" or a valid herdr-core machine identifier.';
  }
  if (pathText.endsWith(".model")) return "Specify a fixed model id instead of an empty string or floating alias (e.g. latest/auto/default/*-latest/opus).";
  if (pathText.endsWith(".account_alias")) return "Use a semantic account alias starting with a letter instead of a numeric account index.";
  if (pathText.endsWith(".account_ref")) return 'Provide a non-empty account_ref without whitespace or control characters (or omit it when adapter = "default").';
  if (pathText.endsWith(".ai_program")) return "Ensure ai_program matches an id defined under [ai_programs.<id>].";
  if (pathText.endsWith(".merge_method")) return "Set merge_method to one of: rebase, squash, merge.";
  if (/^account_bindings\.\d+$/u.test(pathText) && issue.message.includes("duplicate")) {
    return "Remove the duplicate (machine_id, account_alias) binding so each machine and alias pair is declared once.";
  }
  if (issue.code === "unrecognized_keys") return `Remove unknown keys (${issue.keys.join(", ")}) or check field spelling.`;
  if (pathText.startsWith("merge.")) return "Check that the [merge] setting is a positive integer within the allowed range in orchestration-tables.toml.";
  return "Check the expected field type and constraints against orchestration-tables.toml.";
}

function buildZodIssues(
  issues: readonly z.core.$ZodIssue[],
  lookup: OrchestrationPathLookup,
  bindingCtx: AccountBindingSourceContext,
): OrchestrationConfigIssue[] {
  return issues.map((issue) => {
    const rawPath = issue.code === "unrecognized_keys" && issue.keys[0] !== undefined ? [...issue.path, issue.keys[0]] : issue.path;
    const tomlPath = mapIssuePathToTomlPath(rawPath, lookup.idsBySection);
    const pathText = tomlPath.join(".");
    const { source, line } = tomlPath[0] === "account_bindings"
      ? locateAccountBindingIssueSource(tomlPath, bindingCtx)
      : locateIssueSource(tomlPath, lookup);
    return { source, line, path: pathText, message: issue.message, hint: hintForIssue(issue, pathText) };
  });
}

function resolveOverrideInput(options?: LoadOrchestrationConfigOptions): { readonly source: string | null; readonly text: string | null } {
  if (options?.localOverrideToml !== undefined) return { source: options.localOverridePath ?? "orchestration.toml", text: options.localOverrideToml };
  if (options?.localOverridePath !== undefined) {
    const text = readOptionalFile(options.localOverridePath);
    return { source: text !== null ? options.localOverridePath : null, text };
  }
  return { source: null, text: null };
}

function mergeSectionOrThrow(
  sectionName: string, baseRaw: unknown, overrideRaw: unknown,
  overrideSource: string | null, overrideText: string | null, defaultsText: string,
): ReturnType<typeof mergeKeyedSection> {
  try {
    return mergeKeyedSection(sectionName, normalizeKeyedSection(baseRaw, sectionName), normalizeKeyedSection(overrideRaw, sectionName));
  } catch (err: unknown) {
    const path = err instanceof SectionNormalizeError ? err.path : [sectionName];
    const message = err instanceof Error ? err.message : String(err);
    const source = overrideSource ?? "orchestration-tables.toml";
    throw new OrchestrationConfigError([{
      source, line: findTomlPathLine(overrideText ?? defaultsText, path), path: path.join("."), message,
      hint: `Use [${sectionName}.<id>] tables (or [[${sectionName}]] with unique id = "...").`,
    }]);
  }
}

function mergeSingleTableOrThrow(
  sectionName: string, baseRaw: unknown, overrideRaw: unknown,
  overrideSource: string | null, overrideText: string | null, defaultsText: string,
): ReturnType<typeof mergeSingleTableSection> {
  try {
    return mergeSingleTableSection(sectionName, baseRaw, overrideRaw);
  } catch (err: unknown) {
    const path = err instanceof SectionNormalizeError ? err.path : [sectionName];
    const message = err instanceof Error ? err.message : String(err);
    const source = overrideRaw !== undefined && overrideSource !== null ? overrideSource : "orchestration-tables.toml";
    const text = overrideRaw !== undefined && overrideText !== null ? overrideText : defaultsText;
    throw new OrchestrationConfigError([{
      source, line: findTomlPathLine(text, path), path: path.join("."), message,
      hint: `Declare [${sectionName}] as a TOML table.`,
    }]);
  }
}

function buildProjectMergeMethodOrigins(
  projectOverrides: ProjectOverridesTable,
  lookup: OrchestrationPathLookup,
): Readonly<Record<string, OrchestrationFieldOrigin>> {
  const origins: Record<string, OrchestrationFieldOrigin> = {};
  for (const entry of projectOverrides) {
    if (entry.mergeMethod === undefined) continue;
    const tomlPath = ["projects", entry.id, "merge_method"];
    const loc = locateIssueSource(tomlPath, lookup);
    origins[entry.id] = { source: loc.source, line: loc.line, path: tomlPath.join(".") };
  }
  return origins;
}

function rowsToArray(rows: Readonly<Record<string, Record<string, unknown>>>): { readonly ids: readonly string[]; readonly items: Record<string, unknown>[] } {
  const entries = Object.entries(rows);
  return { ids: entries.map(([id]) => id), items: entries.map(([id, row]) => convertRowKeysToCamel(id, row)) };
}

function collectOrigins(sections: readonly ReadonlyMap<string, MergedFieldOrigin>[]): Map<string, MergedFieldOrigin> {
  const merged = new Map<string, MergedFieldOrigin>();
  for (const map of sections) {
    for (const [key, origin] of map) merged.set(key, origin);
  }
  return merged;
}

/**
 * Synchronously resolves effective role IDs from bundled defaults merged with
 * an optional local `orchestration.toml` override, without loading `@orca-board/contract`.
 */
export function resolveEffectiveOrchestrationRoleIds(options?: {
  readonly localOverrideToml?: string;
  readonly localOverridePath?: string;
}): ReadonlySet<string> {
  const defaultsText = readFileSync(ORCHESTRATION_DEFAULTS_TOML_PATH, "utf8");
  const defaultsDoc = parseTomlOrThrow("orchestration-tables.toml", defaultsText);
  const override = resolveOverrideInput(options);
  const overrideDoc = override.text !== null && override.text.trim().length > 0
    ? parseTomlOrThrow(override.source ?? ORCHESTRATION_OVERRIDE_FILE_NAME, override.text)
    : {};
  const roleMerged = mergeSectionOrThrow("roles", defaultsDoc["roles"], overrideDoc["roles"], override.source, override.text, defaultsText);
  return new Set(Object.keys(roleMerged.rows));
}

function buildOrchestrationLookup(params: {
  readonly rolesIds: readonly string[];
  readonly programIds: readonly string[];
  readonly workflowIds: readonly string[];
  readonly projectIds: readonly string[];
  readonly fieldOriginMaps: readonly ReadonlyMap<string, MergedFieldOrigin>[];
  readonly rowOriginMaps: readonly ReadonlyMap<string, MergedFieldOrigin>[];
  readonly envOverrides: ReturnType<typeof applyRoleEnvOverrides>;
  readonly override: { readonly source: string | null; readonly text: string | null };
  readonly defaultsText: string;
}): OrchestrationPathLookup {
  return {
    idsBySection: { roles: params.rolesIds, aiPrograms: params.programIds, workflow: params.workflowIds, projectOverrides: params.projectIds },
    fieldOrigins: collectOrigins(params.fieldOriginMaps),
    rowOrigins: collectOrigins(params.rowOriginMaps),
    envOverrides: params.envOverrides, overrideSource: params.override.source, overrideToml: params.override.text, defaultsToml: params.defaultsText,
  };
}

export async function loadOrchestrationConfig(options?: LoadOrchestrationConfigOptions): Promise<LoadedOrchestrationConfig> {
  const { OrchestrationTablesSchema, REPORT_KINDS, sha256Hex } = await import("@orca-board/contract");
  const defaultsText = readFileSync(ORCHESTRATION_DEFAULTS_TOML_PATH, "utf8");
  const defaultsDoc = parseTomlOrThrow("orchestration-tables.toml", defaultsText);
  assertKnownTopLevelSections(defaultsDoc, "orchestration-tables.toml", defaultsText);
  const override = resolveOverrideInput(options);
  const overrideDoc = override.text !== null && override.text.trim().length > 0
    ? parseTomlOrThrow(override.source ?? "orchestration.toml", override.text)
    : {};
  if (override.text !== null) assertKnownTopLevelSections(overrideDoc, override.source ?? "orchestration.toml", override.text);

  const roleMerged = mergeSectionOrThrow("roles", defaultsDoc["roles"], overrideDoc["roles"], override.source, override.text, defaultsText);
  const progMerged = mergeSectionOrThrow("ai_programs", defaultsDoc["ai_programs"], overrideDoc["ai_programs"], override.source, override.text, defaultsText);
  const flowMerged = mergeSectionOrThrow("workflow", defaultsDoc["workflow"], overrideDoc["workflow"], override.source, override.text, defaultsText);
  const mergeMerged = mergeSingleTableOrThrow("merge", defaultsDoc["merge"], overrideDoc["merge"], override.source, override.text, defaultsText);
  const projectsMerged = mergeSectionOrThrow("projects", defaultsDoc["projects"], overrideDoc["projects"], override.source, override.text, defaultsText);
  const defaultBindings = normalizeAccountBindingsSection(defaultsDoc["account_bindings"], "orchestration-tables.toml", defaultsText);
  if (!defaultBindings.ok) throw new OrchestrationConfigError([defaultBindings.issue]);
  const overrideBindings = normalizeAccountBindingsSection(overrideDoc["account_bindings"], override.source ?? ORCHESTRATION_OVERRIDE_FILE_NAME, override.text ?? "");
  if (!overrideBindings.ok) throw new OrchestrationConfigError([overrideBindings.issue]);
  const envOverrides = applyRoleEnvOverrides(roleMerged.rows, options?.env ?? {});

  const rolesList = rowsToArray(roleMerged.rows);
  const programsList = rowsToArray(progMerged.rows);
  const workflowList = rowsToArray(flowMerged.rows);
  const projectsList = rowsToArray(projectsMerged.rows);
  const lookup = buildOrchestrationLookup({
    rolesIds: rolesList.ids, programIds: programsList.ids, workflowIds: workflowList.ids, projectIds: projectsList.ids,
    fieldOriginMaps: [roleMerged.fieldOrigins, progMerged.fieldOrigins, flowMerged.fieldOrigins, mergeMerged.fieldOrigins, projectsMerged.fieldOrigins],
    rowOriginMaps: [roleMerged.rowOrigins, progMerged.rowOrigins, flowMerged.rowOrigins, projectsMerged.rowOrigins],
    envOverrides, override, defaultsText,
  });
  const bindingCtx: AccountBindingSourceContext = {
    defaultsCount: defaultBindings.items.length, overrideSource: override.source, overrideToml: override.text, defaultsToml: defaultsText,
  };
  const parsed = OrchestrationTablesSchema.safeParse({
    roles: rolesList.items, aiPrograms: programsList.items, workflow: workflowList.items,
    accountBindings: [...defaultBindings.items, ...overrideBindings.items],
    merge: convertKeysToCamel(mergeMerged.row), projectOverrides: projectsList.items, reportKinds: [...REPORT_KINDS],
  });
  if (!parsed.success) throw new OrchestrationConfigError(buildZodIssues(parsed.error.issues, lookup, bindingCtx));
  const projectMergeMethodOrigins = buildProjectMergeMethodOrigins(parsed.data.projectOverrides, lookup);
  return { version: sha256Hex(canonicalJson(parsed.data)), ...parsed.data, projectMergeMethodOrigins };
}
