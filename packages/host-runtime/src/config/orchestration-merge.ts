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

interface SectionRowMeta {
  readonly arrayIndex: number | null;
}

export interface NormalizedSection {
  readonly rows: Record<string, Record<string, unknown>>;
  readonly metaById: ReadonlyMap<string, SectionRowMeta>;
}

export class SectionNormalizeError extends Error {
  readonly path: readonly string[];

  constructor(message: string, path: readonly string[]) {
    super(message);
    this.name = "SectionNormalizeError";
    this.path = path;
  }
}

function normalizeArraySection(
  raw: readonly unknown[],
  sectionName: string,
): NormalizedSection {
  const rows: Record<string, Record<string, unknown>> = {};
  const metaById = new Map<string, SectionRowMeta>();
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isPlainObject(item) || typeof item["id"] !== "string" || item["id"].length === 0) {
      throw new SectionNormalizeError(
        `Invalid ${sectionName} entry: array-of-tables entries must have a non-empty string id`,
        [sectionName, String(i), "id"],
      );
    }
    const { id, ...rest } = item;
    if (metaById.has(id)) {
      throw new SectionNormalizeError(
        `Duplicate ${sectionName} id "${id}" in array-of-tables override`,
        [sectionName, String(i), "id"],
      );
    }
    rows[id] = rest;
    metaById.set(id, { arrayIndex: i });
  }
  return { rows, metaById };
}

/**
 * Normalizes a TOML table section (either keyed `[section.<id>]` or array-of-tables
 * `[[section]]` with an `id` field) into a keyed record plus per-id layout metadata.
 */
export function normalizeKeyedSection(
  raw: unknown,
  sectionName: string,
): NormalizedSection {
  if (raw === undefined) {
    return { rows: {}, metaById: new Map() };
  }
  if (Array.isArray(raw)) {
    return normalizeArraySection(raw, sectionName);
  }
  if (!isPlainObject(raw)) {
    throw new SectionNormalizeError(
      `Invalid ${sectionName} section: expected a table`,
      [sectionName],
    );
  }
  const rows: Record<string, Record<string, unknown>> = {};
  const metaById = new Map<string, SectionRowMeta>();
  for (const [id, entry] of Object.entries(raw)) {
    if (!isPlainObject(entry)) {
      throw new SectionNormalizeError(
        `Invalid ${sectionName}.${id} entry: expected a table`,
        [sectionName, id],
      );
    }
    rows[id] = entry;
    metaById.set(id, { arrayIndex: null });
  }
  return { rows, metaById };
}

export interface MergedFieldOrigin {
  readonly layer: "defaults" | "override";
  readonly arrayIndex: number | null;
}

export interface MergedSectionResult {
  readonly rows: Record<string, Record<string, unknown>>;
  readonly fieldOrigins: ReadonlyMap<string, MergedFieldOrigin>;
}

function originKey(sectionName: string, id: string, field: string): string {
  return `${sectionName}.${id}.${field}`;
}

/**
 * Merges a keyed section from defaults and an optional local override TOML,
 * supporting `remove = true` and tracking exact origin/array index per field.
 */
export function mergeKeyedSection(
  sectionName: string,
  base: NormalizedSection,
  override: NormalizedSection,
): MergedSectionResult {
  const merged = new Map<string, Record<string, unknown>>();
  const fieldOrigins = new Map<string, MergedFieldOrigin>();
  for (const [id, row] of Object.entries(base.rows)) {
    merged.set(id, { ...row });
    const meta = base.metaById.get(id);
    for (const key of Object.keys(row)) {
      fieldOrigins.set(originKey(sectionName, id, key), {
        layer: "defaults",
        arrayIndex: meta?.arrayIndex ?? null,
      });
    }
  }
  for (const [id, patch] of Object.entries(override.rows)) {
    if (patch["remove"] === true) {
      merged.delete(id);
      continue;
    }
    const rest: Record<string, unknown> = { ...patch };
    delete rest["remove"];
    const meta = override.metaById.get(id);
    for (const key of Object.keys(rest)) {
      fieldOrigins.set(originKey(sectionName, id, key), {
        layer: "override",
        arrayIndex: meta?.arrayIndex ?? null,
      });
    }
    const existing = merged.get(id);
    merged.set(
      id,
      existing !== undefined ? mergeConfigRecords(existing, rest) : rest,
    );
  }
  return { rows: Object.fromEntries(merged), fieldOrigins };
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
  reportContracts: "report_contracts",
};

export interface OrchestrationPathLookup {
  readonly idsBySection: Readonly<Record<string, readonly string[]>>;
  readonly fieldOrigins: ReadonlyMap<string, MergedFieldOrigin>;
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

function lookupLineFromOrigin(
  tomlPath: readonly string[],
  origin: MergedFieldOrigin,
  lookup: OrchestrationPathLookup,
): { readonly source: string; readonly line: number | null } | null {
  const section = tomlPath[0];
  const effectivePath = origin.arrayIndex !== null && section !== undefined
    ? [section, String(origin.arrayIndex), ...tomlPath.slice(2)]
    : tomlPath;
  if (origin.layer === "override" && lookup.overrideToml !== null && lookup.overrideSource !== null) {
    return { source: lookup.overrideSource, line: findTomlPathLine(lookup.overrideToml, effectivePath) };
  }
  if (origin.layer === "defaults") {
    return { source: "orchestration-tables.toml", line: findTomlPathLine(lookup.defaultsToml, effectivePath) };
  }
  return null;
}

export function locateIssueSource(
  tomlPath: readonly string[],
  lookup: OrchestrationPathLookup,
): { readonly source: string; readonly line: number | null } {
  const [section, id, field] = tomlPath;
  if (section === "roles" && id !== undefined && field !== undefined) {
    const envMatch = lookup.envOverrides.find((entry) => entry.roleId === id && entry.field === field);
    if (envMatch !== undefined) return { source: `env:${envMatch.envKey}`, line: null };
  }
  if (section !== undefined && id !== undefined && field !== undefined) {
    const origin = lookup.fieldOrigins.get(originKey(section, id, field));
    const located = origin !== undefined ? lookupLineFromOrigin(tomlPath, origin, lookup) : null;
    if (located !== null) return located;
  }
  if (lookup.overrideToml !== null && lookup.overrideSource !== null) {
    const overrideLine = findTomlPathLine(lookup.overrideToml, tomlPath);
    if (overrideLine !== null) return { source: lookup.overrideSource, line: overrideLine };
  }
  return { source: "orchestration-tables.toml", line: findTomlPathLine(lookup.defaultsToml, tomlPath) };
}
