import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type {
  AccountBindingTable,
  AiProgramTable,
  MainAheadWatchTable,
  ModelTiers,
  OrchestrationLimits,
  OrchestrationMergeConfig,
  OrchestrationWorktreeConfig,
  ProjectOverridesTable,
  RoleTable,
  WorkflowTable,
} from "@orca-board/contract";
import type { z } from "zod";
import {
  checkLocalMachineKeyDuplicates,
  locateAccountBindingIssueSource,
  normalizeAccountBindingsSection,
  type AccountBindingSourceContext,
} from "./account-bindings-config.ts";
import {
  checkAccountCommandGuards,
  checkLiaisonAccountGuards,
  findMissingDefaultLimitKeys,
  type OrchestrationConfigWarningSink,
} from "./orchestration-account-guards.ts";
import {
  canonicalJson,
  convertKeysToCamel,
  convertRowKeysToCamel,
  locateIssueSource,
  mapIssuePathToTomlPath,
  type IssueLocation,
  type OrchestrationPathLookup,
} from "./orchestration-merge.ts";
import {
  buildOrchestrationLookup,
  buildProjectMergeMethodOrigins,
  formatOrchestrationIssueHint,
  normalizeGeneratedFiles,
  type OrchestrationFieldOrigin,
} from "./orchestration-projects-config.ts";
import { applyRoleEnvOverrides, expandRoleInheritance, fallbacksToArray, mergeRoleRow, type ExpandedRoles } from "../work-groups/role-expansion.ts";
import {
  OrchestrationConfigError,
  assertKnownTopLevelSections,
  mergeSectionOrThrow,
  mergeSingleTableOrThrow,
  parseTomlOrThrow,
  readOptionalFile,
  type OrchestrationConfigIssue,
} from "./orchestration-source.ts";

export { OrchestrationConfigError, type OrchestrationConfigIssue, type OrchestrationFieldOrigin };

export const ORCHESTRATION_DEFAULTS_TOML_PATH = resolve(import.meta.dirname, "orchestration-tables.toml");
export const ORCHESTRATION_OVERRIDE_FILE_NAME = "orchestration.toml";

export interface LoadOrchestrationConfigOptions extends OrchestrationConfigWarningSink {
  /** Test injection: replaces the bundled default table text (reported under `defaultsSource`). */
  readonly defaultsToml?: string;
  readonly defaultsSource?: string;
  readonly localOverrideToml?: string;
  readonly localOverridePath?: string;
  readonly localCoreId?: string | null;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface LoadedOrchestrationConfig {
  readonly version: string;
  readonly modelTiers: ModelTiers;
  readonly roles: RoleTable;
  readonly aiPrograms: AiProgramTable;
  readonly workflow: WorkflowTable;
  readonly accountBindings: AccountBindingTable;
  readonly limits: OrchestrationLimits;
  readonly mainAhead: MainAheadWatchTable;
  readonly worktree: OrchestrationWorktreeConfig;
  readonly reportKinds: readonly ["done", "decide", "stuck"];
  readonly merge: OrchestrationMergeConfig;
  readonly projectOverrides: ProjectOverridesTable;
  readonly projectMergeMethodOrigins: Readonly<Record<string, OrchestrationFieldOrigin>>;
}

function buildZodIssues(
  issues: readonly z.core.$ZodIssue[],
  lookup: OrchestrationPathLookup,
  bindingCtx: AccountBindingSourceContext,
): OrchestrationConfigIssue[] {
  return issues.map((issue) => {
    const rawPath = issue.code === "unrecognized_keys" && issue.keys[0] !== undefined ? [...issue.path, issue.keys[0]] : issue.path;
    const tomlPath = mapIssuePathToTomlPath(rawPath, lookup);
    const pathText = tomlPath.join(".");
    const { source, line, inheritedFrom }: IssueLocation = tomlPath[0] === "account_bindings"
      ? locateAccountBindingIssueSource(tomlPath, bindingCtx)
      : locateIssueSource(tomlPath, lookup);
    const message = inheritedFrom === undefined ? issue.message : `${issue.message} (inherited from ${inheritedFrom})`;
    return { source, line, path: pathText, message, hint: formatOrchestrationIssueHint(issue, pathText) };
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

function rowsToArray(rows: Readonly<Record<string, Record<string, unknown>>>): { readonly ids: readonly string[]; readonly items: Record<string, unknown>[] } {
  const entries = Object.entries(rows);
  return { ids: entries.map(([id]) => id), items: entries.map(([id, row]) => convertRowKeysToCamel(id, row)) };
}

/** Resolves `extends` on the merged role rows; environment overrides come after it and never reach child roles. */
function expandRolesOrThrow(roleMerged: ReturnType<typeof mergeSectionOrThrow>, lookup: OrchestrationPathLookup): ExpandedRoles {
  const expanded = expandRoleInheritance(roleMerged);
  if (expanded.issues.length > 0) {
    throw new OrchestrationConfigError(expanded.issues.map(({ path, message, hint }) => {
      const { source, line } = locateIssueSource(path, lookup);
      return { source, line, path: path.join("."), message, hint };
    }));
  }
  return expanded;
}

function rolesToArray(rows: ExpandedRoles["rows"]): ReturnType<typeof rowsToArray> & { readonly fallbackIdsByRole: Record<string, readonly string[]> } {
  const list = rowsToArray(rows);
  const fallbackIdsByRole: Record<string, readonly string[]> = {};
  const items = list.items.map((item, index) => {
    const id = list.ids[index] ?? "";
    const { ids, items: fallbacks } = fallbacksToArray(rows[id] ?? {});
    fallbackIdsByRole[id] = ids;
    return { ...item, fallbacks };
  });
  return { ids: list.ids, items, fallbackIdsByRole };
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
  const roleMerged = mergeSectionOrThrow("roles", defaultsDoc["roles"], overrideDoc["roles"], override.source, override.text, defaultsText, mergeRoleRow);
  return new Set(Object.keys(roleMerged.rows));
}

function readDefaultsOrThrow(
  options: LoadOrchestrationConfigOptions | undefined, knownLimitKeys: readonly string[],
): { readonly defaultsText: string; readonly defaultsSource: string; readonly defaultsDoc: Record<string, unknown> } {
  const defaultsText = options?.defaultsToml ?? readFileSync(ORCHESTRATION_DEFAULTS_TOML_PATH, "utf8");
  const defaultsSource = options?.defaultsSource ?? "orchestration-tables.toml";
  const defaultsDoc = parseTomlOrThrow(defaultsSource, defaultsText);
  assertKnownTopLevelSections(defaultsDoc, defaultsSource, defaultsText);
  const missingLimits = findMissingDefaultLimitKeys(defaultsDoc, defaultsText, defaultsSource, knownLimitKeys);
  if (missingLimits.length > 0) throw new OrchestrationConfigError(missingLimits);
  return { defaultsText, defaultsSource, defaultsDoc };
}

function mergeAllSections(
  defaultsDoc: Readonly<Record<string, unknown>>, defaultsText: string,
  overrideDoc: Readonly<Record<string, unknown>>, override: ReturnType<typeof resolveOverrideInput>,
) {
  const keyed = (name: string, mergeRow?: typeof mergeRoleRow) =>
    mergeSectionOrThrow(name, defaultsDoc[name], overrideDoc[name], override.source, override.text, defaultsText, mergeRow);
  const single = (name: string) =>
    mergeSingleTableOrThrow(name, defaultsDoc[name], overrideDoc[name], override.source, override.text, defaultsText);
  return {
    roles: keyed("roles", mergeRoleRow), programs: keyed("ai_programs"), workflow: keyed("workflow"),
    projects: keyed("projects"), mainAhead: keyed("main_ahead"),
    merge: single("merge"), limits: single("limits"), worktree: single("worktree"), modelTiers: single("model_tiers"),
  };
}

function readBindingsOrThrow(raw: unknown, source: string, text: string): readonly Record<string, unknown>[] {
  const bindings = normalizeAccountBindingsSection(raw, source, text);
  if (!bindings.ok) throw new OrchestrationConfigError([bindings.issue]);
  return bindings.items;
}

export async function loadOrchestrationConfig(options?: LoadOrchestrationConfigOptions): Promise<LoadedOrchestrationConfig> {
  return (await loadOrchestrationConfigWithOrigins(options)).config;
}

/** Same load, plus the layer and role each field was taken from (kept out of the config so its version does not depend on them). */
export async function loadOrchestrationConfigWithOrigins(options?: LoadOrchestrationConfigOptions): Promise<{
  readonly config: LoadedOrchestrationConfig;
  readonly origins: Pick<OrchestrationPathLookup, "fieldOrigins" | "envOverrides">;
}> {
  const { OrchestrationLimitsSchema, OrchestrationTablesSchema, REPORT_KINDS, isLocalMachineBindingKey, sha256Hex, sortRoleFallbacks, resolveRoleCandidates, findAccountCommandProblems } = await import("@orca-board/contract");
  const { defaultsText, defaultsSource, defaultsDoc } = readDefaultsOrThrow(options, Object.keys(OrchestrationLimitsSchema.shape));
  const override = resolveOverrideInput(options);
  const overrideSource = override.source ?? ORCHESTRATION_OVERRIDE_FILE_NAME;
  const overrideDoc = override.text !== null && override.text.trim().length > 0 ? parseTomlOrThrow(overrideSource, override.text) : {};
  if (override.text !== null) assertKnownTopLevelSections(overrideDoc, overrideSource, override.text);

  const merged = mergeAllSections(defaultsDoc, defaultsText, overrideDoc, override);
  const defaultBindings = readBindingsOrThrow(defaultsDoc["account_bindings"], defaultsSource, defaultsText);
  const overrideBindings = readBindingsOrThrow(overrideDoc["account_bindings"], overrideSource, override.text ?? "");
  const programsList = rowsToArray(merged.programs.rows);
  const workflowList = rowsToArray(merged.workflow.rows);
  const projectsList = rowsToArray(merged.projects.rows);
  const mainAheadList = rowsToArray(merged.mainAhead.rows);
  const sections = Object.values(merged);
  const baseLookup = buildOrchestrationLookup({
    rolesIds: Object.keys(merged.roles.rows), programIds: programsList.ids, workflowIds: workflowList.ids,
    projectIds: projectsList.ids, mainAheadIds: mainAheadList.ids, fallbackIdsByRole: {},
    fieldOriginMaps: sections.map((section) => section.fieldOrigins),
    rowOriginMaps: sections.flatMap((section) => ("rowOrigins" in section ? [section.rowOrigins] : [])),
    envOverrides: [], override, defaultsText,
  });
  const expanded = expandRolesOrThrow(merged.roles, baseLookup);
  const envOverrides = applyRoleEnvOverrides(expanded.rows, options?.env ?? {});
  const rolesList = rolesToArray(expanded.rows);
  const lookup: OrchestrationPathLookup = {
    ...baseLookup, envOverrides, fallbackIdsByRole: rolesList.fallbackIdsByRole,
    fieldOrigins: new Map([...baseLookup.fieldOrigins, ...expanded.fieldOrigins]),
  };
  const bindingCtx: AccountBindingSourceContext = {
    defaultsCount: defaultBindings.length, overrideSource: override.source, overrideToml: override.text, defaultsToml: defaultsText,
  };
  const parsed = OrchestrationTablesSchema.safeParse({
    modelTiers: convertKeysToCamel(merged.modelTiers.row),
    roles: rolesList.items, aiPrograms: programsList.items, workflow: workflowList.items,
    accountBindings: [...defaultBindings, ...overrideBindings],
    merge: convertKeysToCamel(merged.merge.row), projectOverrides: projectsList.items,
    limits: convertKeysToCamel(merged.limits.row), mainAhead: mainAheadList.items,
    worktree: convertKeysToCamel(merged.worktree.row), reportKinds: [...REPORT_KINDS],
  });
  if (!parsed.success) throw new OrchestrationConfigError(buildZodIssues(parsed.error.issues, lookup, bindingCtx));
  const generated = normalizeGeneratedFiles(parsed.data.projectOverrides);
  if (generated.issues.length > 0) throw new OrchestrationConfigError(buildZodIssues(generated.issues, lookup, bindingCtx));
  const localDupIssues = checkLocalMachineKeyDuplicates(parsed.data.accountBindings, options?.localCoreId, bindingCtx, isLocalMachineBindingKey);
  if (localDupIssues.length > 0) throw new OrchestrationConfigError(localDupIssues);
  const roles = parsed.data.roles.map((role) => ({ ...role, fallbacks: sortRoleFallbacks(role.fallbacks ?? []) }));
  const liaisonIssues = checkLiaisonAccountGuards(roles, parsed.data.accountBindings, bindingCtx, { ...options });
  if (liaisonIssues.length > 0) throw new OrchestrationConfigError(liaisonIssues);
  const tables = { ...parsed.data, roles, projectOverrides: generated.projects };
  const commandIssues = checkAccountCommandGuards(tables, { resolveRoleCandidates, findAccountCommandProblems }, (path) => locateIssueSource(path, lookup));
  if (commandIssues.length > 0) throw new OrchestrationConfigError(commandIssues);
  const projectMergeMethodOrigins = buildProjectMergeMethodOrigins(tables.projectOverrides, lookup);
  return { config: { version: sha256Hex(canonicalJson(tables)), ...tables, projectMergeMethodOrigins }, origins: lookup };
}
