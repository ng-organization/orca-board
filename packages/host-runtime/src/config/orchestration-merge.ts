import { findTomlPathLine, mergeConfigRecords } from "./toml-merge.ts";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function camelToSnakeKey(key: string): string {
  return key.replace(/[A-Z]/gu, (ch) => `_${ch.toLowerCase()}`);
}

function snakeToCamelKey(key: string): string {
  return key.replace(/_([a-z])/gu, (match) => match.slice(1).toUpperCase());
}

/**
 * Normalizes a TOML table section (either keyed `[section.<id>]` or array-of-tables
 * `[[section]]` with an `id` field) into a keyed record of row objects.
 */
export function normalizeKeyedSection(
  raw: unknown,
  sectionName: string,
): Record<string, Record<string, unknown>> {
  if (raw === undefined) {
    return {};
  }
  const result: Record<string, Record<string, unknown>> = {};
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!isPlainObject(item) || typeof item["id"] !== "string" || item["id"].length === 0) {
        throw new Error(`Invalid ${sectionName} entry: array-of-tables entries must have a non-empty string id`);
      }
      const { id, ...rest } = item;
      result[id] = rest;
    }
    return result;
  }
  if (!isPlainObject(raw)) {
    throw new Error(`Invalid ${sectionName} section: expected a table`);
  }
  for (const [id, entry] of Object.entries(raw)) {
    if (!isPlainObject(entry)) {
      throw new Error(`Invalid ${sectionName}.${id} entry: expected a table`);
    }
    result[id] = entry;
  }
  return result;
}

/**
 * Merges a keyed section from defaults and an optional local override TOML,
 * supporting `remove = true` on override entries.
 */
export function mergeKeyedSection(
  base: Readonly<Record<string, Record<string, unknown>>>,
  override: Readonly<Record<string, Record<string, unknown>>>,
): Record<string, Record<string, unknown>> {
  const merged = new Map<string, Record<string, unknown>>();
  for (const [id, row] of Object.entries(base)) {
    merged.set(id, { ...row });
  }
  for (const [id, patch] of Object.entries(override)) {
    if (patch["remove"] === true) {
      merged.delete(id);
      continue;
    }
    const rest: Record<string, unknown> = { ...patch };
    delete rest["remove"];
    const existing = merged.get(id);
    merged.set(
      id,
      existing !== undefined
        ? mergeConfigRecords(existing, rest)
        : rest,
    );
  }
  return Object.fromEntries(merged);
}

const ROLE_ENV_FIELDS: readonly { readonly suffix: string; readonly field: string }[] = [
  { suffix: "AI_PROGRAM", field: "ai_program" },
  { suffix: "MODEL", field: "model" },
  { suffix: "MACHINE", field: "machine" },
  { suffix: "ACCOUNT", field: "account_alias" },
];

export interface EnvRoleOverrideEntry {
  readonly envKey: string;
  readonly roleId: string;
  readonly field: string;
}

export function applyRoleEnvOverrides(
  roles: Record<string, Record<string, unknown>>,
  env: Readonly<Record<string, string | undefined>>,
): readonly EnvRoleOverrideEntry[] {
  const applied: EnvRoleOverrideEntry[] = [];
  for (const [roleId, roleRow] of Object.entries(roles)) {
    const prefix = `ORCA_ROLE_${roleId.toUpperCase().replaceAll("-", "_")}_`;
    for (const { suffix, field } of ROLE_ENV_FIELDS) {
      const envKey = `${prefix}${suffix}`;
      const raw = env[envKey]?.trim();
      if (raw !== undefined && raw.length > 0) {
        roleRow[field] = raw;
        applied.push({ envKey, roleId, field });
      }
    }
  }
  return applied;
}

export function convertRowKeysToCamel(
  id: string,
  row: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { id };
  for (const [key, value] of Object.entries(row)) {
    out[snakeToCamelKey(key)] = value;
  }
  return out;
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    const pairs = keys.map(
      (key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`,
    );
    return `{${pairs.join(",")}}`;
  }
  return JSON.stringify(value);
}

const SECTION_TO_TOML_KEY: Readonly<Record<string, string>> = {
  roles: "roles",
  aiPrograms: "ai_programs",
  workflow: "workflow",
  reportKinds: "report_contracts",
};

export interface OrchestrationPathLookup {
  readonly idsBySection: Readonly<Record<string, readonly string[]>>;
  readonly envOverrides: readonly EnvRoleOverrideEntry[];
  readonly overrideSource: string | null;
  readonly overrideToml: string | null;
  readonly defaultsToml: string;
}

export function mapIssuePathToTomlPath(
  path: readonly PropertyKey[],
  idsBySection: Readonly<Record<string, readonly string[]>>,
): readonly string[] {
  const head = path[0];
  if (typeof head !== "string") {
    return path.map(String);
  }
  const tomlSection = SECTION_TO_TOML_KEY[head] ?? camelToSnakeKey(head);
  const second = path[1];
  const ids = idsBySection[head];
  if (typeof second === "number" && ids !== undefined) {
    const entryId = ids[second];
    const rest = path.slice(2).map((segment) =>
      typeof segment === "string" ? camelToSnakeKey(segment) : String(segment),
    );
    return entryId !== undefined
      ? [tomlSection, entryId, ...rest]
      : [tomlSection, String(second), ...rest];
  }
  return [
    tomlSection,
    ...path.slice(1).map((segment) =>
      typeof segment === "string" ? camelToSnakeKey(segment) : String(segment),
    ),
  ];
}

export function locateIssueSource(
  tomlPath: readonly string[],
  lookup: OrchestrationPathLookup,
): { readonly source: string; readonly line: number | null } {
  if (tomlPath[0] === "roles" && typeof tomlPath[1] === "string" && typeof tomlPath[2] === "string") {
    const envMatch = lookup.envOverrides.find(
      (entry) => entry.roleId === tomlPath[1] && entry.field === tomlPath[2],
    );
    if (envMatch !== undefined) {
      return { source: `env:${envMatch.envKey}`, line: null };
    }
  }
  if (lookup.overrideToml !== null && lookup.overrideSource !== null) {
    const overrideLine = findTomlPathLine(lookup.overrideToml, tomlPath);
    if (overrideLine !== null) {
      return { source: lookup.overrideSource, line: overrideLine };
    }
  }
  return {
    source: "orchestration-defaults.toml",
    line: findTomlPathLine(lookup.defaultsToml, tomlPath),
  };
}
