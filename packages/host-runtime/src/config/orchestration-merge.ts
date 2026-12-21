import { findTomlPathLine, mergeConfigRecords, parseTomlKeyPath } from "./toml-merge.ts";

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

function normalizeArraySection(raw: readonly unknown[], sectionName: string): NormalizedSection {
  const rows: Record<string, Record<string, unknown>> = {};
  const metaById = new Map<string, SectionRowMeta>();
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isPlainObject(item) || typeof item["id"] !== "string" || item["id"].length === 0) {
      throw new SectionNormalizeError(`Invalid ${sectionName} entry: array-of-tables entries must have a non-empty string id`, [sectionName, String(i), "id"]);
    }
    const { id, ...rest } = item;
    if (metaById.has(id)) {
      throw new SectionNormalizeError(`Duplicate ${sectionName} id "${id}" in array-of-tables override`, [sectionName, String(i), "id"]);
    }
    rows[id] = rest;
    metaById.set(id, { arrayIndex: i });
  }
  return { rows, metaById };
}

export function normalizeKeyedSection(raw: unknown, sectionName: string): NormalizedSection {
  if (raw === undefined) return { rows: {}, metaById: new Map() };
  if (Array.isArray(raw)) return normalizeArraySection(raw, sectionName);
  if (!isPlainObject(raw)) throw new SectionNormalizeError(`Invalid ${sectionName} section: expected a table`, [sectionName]);
  const rows: Record<string, Record<string, unknown>> = {};
  const metaById = new Map<string, SectionRowMeta>();
  for (const [id, entry] of Object.entries(raw)) {
    if (!isPlainObject(entry)) throw new SectionNormalizeError(`Invalid ${sectionName}.${id} entry: expected a table`, [sectionName, id]);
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
  readonly rowOrigins: ReadonlyMap<string, MergedFieldOrigin>;
}

function originKey(sectionName: string, id: string, field: string): string {
  return `${sectionName}.${id}.${field}`;
}

function rowOriginKey(sectionName: string, id: string): string {
  return `${sectionName}.${id}`;
}

/**
 * Merges a keyed section from defaults and an optional local override TOML,
 * supporting `remove = true` and tracking exact origin/array index per field and row.
 */
export function mergeKeyedSection(
  sectionName: string,
  base: NormalizedSection,
  override: NormalizedSection,
): MergedSectionResult {
  const merged = new Map<string, Record<string, unknown>>();
  const fieldOrigins = new Map<string, MergedFieldOrigin>();
  const rowOrigins = new Map<string, MergedFieldOrigin>();
  for (const [id, row] of Object.entries(base.rows)) {
    const origin: MergedFieldOrigin = { layer: "defaults", arrayIndex: base.metaById.get(id)?.arrayIndex ?? null };
    merged.set(id, { ...row });
    rowOrigins.set(rowOriginKey(sectionName, id), origin);
    for (const key of Object.keys(row)) fieldOrigins.set(originKey(sectionName, id, key), origin);
  }
  for (const [id, patch] of Object.entries(override.rows)) {
    if (patch["remove"] === true) {
      merged.delete(id);
      rowOrigins.delete(rowOriginKey(sectionName, id));
      continue;
    }
    const rest: Record<string, unknown> = { ...patch };
    delete rest["remove"];
    const origin: MergedFieldOrigin = { layer: "override", arrayIndex: override.metaById.get(id)?.arrayIndex ?? null };
    rowOrigins.set(rowOriginKey(sectionName, id), origin);
    for (const key of Object.keys(rest)) fieldOrigins.set(originKey(sectionName, id, key), origin);
    const existing = merged.get(id);
    merged.set(id, existing !== undefined ? mergeConfigRecords(existing, rest) : rest);
  }
  return { rows: Object.fromEntries(merged), fieldOrigins, rowOrigins };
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

export function convertKeysToCamel(row: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) out[snakeToCamelKey(key)] = value;
  return out;
}

export function convertRowKeysToCamel(id: string, row: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return { id, ...convertKeysToCamel(row) };
}

export function mergeSingleTableSection(sectionName: string, baseRaw: unknown, overrideRaw: unknown): {
  readonly row: Record<string, unknown>;
  readonly fieldOrigins: ReadonlyMap<string, MergedFieldOrigin>;
} {
  if ((baseRaw !== undefined && !isPlainObject(baseRaw)) || (overrideRaw !== undefined && !isPlainObject(overrideRaw))) {
    throw new SectionNormalizeError(`Invalid ${sectionName} section: expected a table`, [sectionName]);
  }
  const baseRow = baseRaw ?? {};
  const overrideRow = overrideRaw ?? {};
  const fieldOrigins = new Map<string, MergedFieldOrigin>();
  for (const key of Object.keys(baseRow)) fieldOrigins.set(`${sectionName}.${key}`, { layer: "defaults", arrayIndex: null });
  for (const key of Object.keys(overrideRow)) fieldOrigins.set(`${sectionName}.${key}`, { layer: "override", arrayIndex: null });
  return { row: mergeConfigRecords(baseRow, overrideRow), fieldOrigins };
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isPlainObject(value)) {
    const pairs = Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${pairs.join(",")}}`;
  }
  return JSON.stringify(value);
}

const SECTION_TO_TOML_KEY: Readonly<Record<string, string>> = {
  roles: "roles",
  aiPrograms: "ai_programs",
  workflow: "workflow",
  merge: "merge",
  projectOverrides: "projects",
};

export interface OrchestrationPathLookup {
  readonly idsBySection: Readonly<Record<string, readonly string[]>>;
  readonly fieldOrigins: ReadonlyMap<string, MergedFieldOrigin>;
  readonly rowOrigins: ReadonlyMap<string, MergedFieldOrigin>;
  readonly envOverrides: readonly EnvRoleOverrideEntry[];
  readonly overrideSource: string | null;
  readonly overrideToml: string | null;
  readonly defaultsToml: string;
}

function mapSegment(segment: PropertyKey): string {
  return typeof segment === "string" ? camelToSnakeKey(segment) : String(segment);
}

export function mapIssuePathToTomlPath(
  path: readonly PropertyKey[],
  idsBySection: Readonly<Record<string, readonly string[]>>,
): readonly string[] {
  const head = path[0];
  if (typeof head !== "string") return path.map(String);
  const tomlSection = SECTION_TO_TOML_KEY[head] ?? camelToSnakeKey(head);
  const second = path[1];
  const ids = idsBySection[head];
  if (typeof second === "number" && ids !== undefined) {
    const entryId = ids[second];
    return [tomlSection, entryId ?? String(second), ...path.slice(2).map(mapSegment)];
  }
  return [tomlSection, ...path.slice(1).map(mapSegment)];
}

function findLineWithArrayFallback(tomlText: string, path: readonly string[]): number | null {
  let current = path;
  while (current.length > 0) {
    const line = findTomlPathLine(tomlText, current);
    if (line !== null) return line;
    const last = current[current.length - 1];
    if (last === undefined || !/^\d+$/u.test(last)) break;
    current = current.slice(0, -1);
  }
  return null;
}

function isHeaderFor(trimmed: string, section: string, id: string, arrayIndex: number | null): boolean {
  if (arrayIndex !== null) {
    if (!trimmed.startsWith("[[") || !trimmed.endsWith("]]")) return false;
    const path = parseTomlKeyPath(trimmed.slice(2, -2).trim());
    return path !== null && path.length === 1 && path[0] === section;
  }
  if (!trimmed.startsWith("[") || trimmed.startsWith("[[") || !trimmed.endsWith("]")) return false;
  const path = parseTomlKeyPath(trimmed.slice(1, -1).trim());
  return path !== null && path.length === 2 && path[0] === section && path[1] === id;
}

function findEntryHeaderLine(tomlText: string, section: string, id: string, arrayIndex: number | null): number | null {
  const lines = tomlText.split(/\r?\n/u);
  let seen = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (!isHeaderFor((lines[i] ?? "").trim(), section, id, arrayIndex)) continue;
    seen += 1;
    if (arrayIndex === null || seen === arrayIndex) return i + 1;
  }
  return findTomlPathLine(tomlText, [section, id]);
}

function lookupLineFromOrigin(
  tomlPath: readonly string[],
  origin: MergedFieldOrigin,
  lookup: OrchestrationPathLookup,
  isRowFallback: boolean,
): { readonly source: string; readonly line: number | null } | null {
  const [section, id] = tomlPath;
  const source = origin.layer === "override" ? lookup.overrideSource : "orchestration-tables.toml";
  const text = origin.layer === "override" ? lookup.overrideToml : lookup.defaultsToml;
  if (source === null || text === null) return null;
  const effectivePath = origin.arrayIndex !== null && section !== undefined ? [section, String(origin.arrayIndex), ...tomlPath.slice(2)] : tomlPath;
  const headerLine = section !== undefined && id !== undefined ? findEntryHeaderLine(text, section, id, origin.arrayIndex) : null;
  return { source, line: isRowFallback ? headerLine : (findLineWithArrayFallback(text, effectivePath) ?? headerLine) };
}

function resolveEnvRoleSource(
  tomlPath: readonly string[],
  envOverrides: readonly EnvRoleOverrideEntry[],
): { readonly source: string; readonly line: number | null } | null {
  const [section, id, field] = tomlPath;
  if (section !== "roles" || id === undefined || field === undefined) return null;
  const envMatch = envOverrides.find((entry) => entry.roleId === id && entry.field === field);
  return envMatch !== undefined ? { source: `env:${envMatch.envKey}`, line: null } : null;
}

function resolveOriginSource(
  tomlPath: readonly string[],
  lookup: OrchestrationPathLookup,
): { readonly source: string; readonly line: number | null } | null {
  const [section, id, field] = tomlPath;
  if (section === undefined || id === undefined) return null;
  if (section === "merge") {
    const mergeOrigin = lookup.fieldOrigins.get(`${section}.${id}`);
    if (mergeOrigin === undefined) return null;
    const source = mergeOrigin.layer === "override" ? lookup.overrideSource : "orchestration-tables.toml";
    const text = mergeOrigin.layer === "override" ? lookup.overrideToml : lookup.defaultsToml;
    if (source === null || text === null) return null;
    return { source, line: findLineWithArrayFallback(text, tomlPath) };
  }
  const fieldOrigin = field !== undefined ? lookup.fieldOrigins.get(originKey(section, id, field)) : undefined;
  const origin = fieldOrigin ?? lookup.rowOrigins.get(rowOriginKey(section, id));
  return origin !== undefined ? lookupLineFromOrigin(tomlPath, origin, lookup, fieldOrigin === undefined) : null;
}

export function locateIssueSource(
  tomlPath: readonly string[],
  lookup: OrchestrationPathLookup,
): { readonly source: string; readonly line: number | null } {
  const fromEnv = resolveEnvRoleSource(tomlPath, lookup.envOverrides);
  if (fromEnv !== null) return fromEnv;
  const fromOrigin = resolveOriginSource(tomlPath, lookup);
  if (fromOrigin !== null) return fromOrigin;
  if (lookup.overrideToml !== null && lookup.overrideSource !== null) {
    const overrideLine = findLineWithArrayFallback(lookup.overrideToml, tomlPath);
    if (overrideLine !== null) return { source: lookup.overrideSource, line: overrideLine };
  }
  return { source: "orchestration-tables.toml", line: findLineWithArrayFallback(lookup.defaultsToml, tomlPath) };
}
