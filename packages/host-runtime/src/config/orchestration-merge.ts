import { findTomlPathLine, mergeConfigRecords, parseTomlTableHeader } from "./toml-merge.ts";

function camelToSnakeKey(key: string): string {
  return key.replace(/[A-Z]/gu, (ch) => `_${ch.toLowerCase()}`);
}
function snakeToCamelKey(key: string): string {
  return key.replace(/_([a-z])/gu, (match) => match.slice(1).toUpperCase());
}
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
  /** Set when the field came through `extends`: the role whose table actually contains it. */
  readonly inheritedFrom?: string;
}

export interface MergedSectionResult {
  readonly rows: Record<string, Record<string, unknown>>;
  readonly fieldOrigins: ReadonlyMap<string, MergedFieldOrigin>;
  readonly rowOrigins: ReadonlyMap<string, MergedFieldOrigin>;
}

export function fieldOriginKey(...path: readonly string[]): string {
  return path.join("\0");
}

export function rowOriginKey(sectionName: string, id: string): string {
  return fieldOriginKey(sectionName, id);
}

/** Records where a row's fields come from, descending into nested tables so each leaf keeps its own layer. */
function recordFieldOrigins(
  origins: Map<string, MergedFieldOrigin>, path: readonly string[], row: Readonly<Record<string, unknown>>, origin: MergedFieldOrigin,
): void {
  for (const [key, value] of Object.entries(row)) {
    const fieldPath = [...path, key];
    origins.set(fieldOriginKey(...fieldPath), origin);
    if (isPlainObject(value)) recordFieldOrigins(origins, fieldPath, value, origin);
  }
}

/**
 * Merges a keyed section from defaults and an optional local override TOML,
 * supporting `remove = true` and tracking exact origin/array index per field and row.
 * `mergeRow` combines a default row with its local patch.
 */
export function mergeKeyedSection(
  sectionName: string,
  base: NormalizedSection,
  override: NormalizedSection,
  mergeRow: (base: Record<string, unknown>, patch: Record<string, unknown>) => Record<string, unknown> = mergeConfigRecords,
): MergedSectionResult {
  const merged = new Map<string, Record<string, unknown>>();
  const fieldOrigins = new Map<string, MergedFieldOrigin>();
  const rowOrigins = new Map<string, MergedFieldOrigin>();
  for (const [id, row] of Object.entries(base.rows)) {
    const origin: MergedFieldOrigin = { layer: "defaults", arrayIndex: base.metaById.get(id)?.arrayIndex ?? null };
    merged.set(id, { ...row });
    rowOrigins.set(rowOriginKey(sectionName, id), origin);
    recordFieldOrigins(fieldOrigins, [sectionName, id], row, origin);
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
    recordFieldOrigins(fieldOrigins, [sectionName, id], rest, origin);
    const existing = merged.get(id);
    merged.set(id, existing !== undefined ? mergeRow(existing, rest) : rest);
  }
  return { rows: Object.fromEntries(merged), fieldOrigins, rowOrigins };
}

export interface EnvRoleOverrideEntry {
  readonly envKey: string;
  readonly roleId: string;
  readonly field: string;
}

export function convertKeysToCamel(row: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) out[snakeToCamelKey(key)] = value;
  return out;
}

export function convertRowKeysToCamel(id: string, row: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return { id, ...convertKeysToCamel(row) };
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const SECTION_TO_TOML_KEY: Readonly<Record<string, string>> = {
  roles: "roles",
  aiPrograms: "ai_programs",
  workflow: "workflow",
  merge: "merge",
  projectOverrides: "projects",
  limits: "limits",
  mainAhead: "main_ahead",
  worktree: "worktree",
  modelTiers: "model_tiers",
};

export interface OrchestrationPathLookup {
  readonly idsBySection: Readonly<Record<string, readonly string[]>>;
  /** Fallback ids per role, in the array order handed to the contract schema. */
  readonly fallbackIdsByRole: Readonly<Record<string, readonly string[]>>;
  readonly fieldOrigins: ReadonlyMap<string, MergedFieldOrigin>;
  readonly rowOrigins: ReadonlyMap<string, MergedFieldOrigin>;
  readonly envOverrides: readonly EnvRoleOverrideEntry[];
  readonly overrideSource: string | null;
  readonly overrideToml: string | null;
  readonly defaultsToml: string;
}

export interface IssueLocation {
  readonly source: string;
  readonly line: number | null;
  readonly inheritedFrom?: string;
}

function mapSegment(segment: PropertyKey): string {
  return typeof segment === "string" ? camelToSnakeKey(segment) : String(segment);
}

export function mapIssuePathToTomlPath(
  path: readonly PropertyKey[],
  { idsBySection, fallbackIdsByRole }: Pick<OrchestrationPathLookup, "idsBySection" | "fallbackIdsByRole">,
): readonly string[] {
  const head = path[0];
  if (typeof head !== "string") return path.map(String);
  const tomlSection = SECTION_TO_TOML_KEY[head] ?? camelToSnakeKey(head);
  const second = path[1];
  const ids = idsBySection[head];
  if (typeof second === "number" && ids !== undefined) {
    const entryId = ids[second];
    const rest = path.slice(2).map(mapSegment);
    const fallbackId = head === "roles" && path[2] === "fallbacks" ? fallbackIdsByRole[entryId ?? ""]?.[Number(path[3])] : undefined;
    if (fallbackId !== undefined) rest[1] = fallbackId;
    return [tomlSection, entryId ?? String(second), ...rest];
  }
  return [tomlSection, ...path.slice(1).map(mapSegment)];
}

/** Line of the longest prefix of `path` written in the text, never climbing above the row's own fields. */
function findDeepestFieldLine(tomlText: string, path: readonly string[]): number | null {
  for (let depth = path.length; depth >= 3; depth -= 1) {
    const line = findTomlPathLine(tomlText, path.slice(0, depth));
    if (line !== null) return line;
  }
  return null;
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

/** Header line of a single-table section, where a required key that is missing altogether is reported. */
function findSectionHeaderLine(tomlText: string, section: string | undefined): number | null {
  const index = tomlText.split(/\r?\n/u).findIndex((line) => {
    const path = parseTomlTableHeader(line)?.path;
    return path?.length === 1 && path[0] === section;
  });
  return index < 0 ? null : index + 1;
}

function isHeaderFor(line: string, section: string, id: string, arrayIndex: number | null): boolean {
  const header = parseTomlTableHeader(line);
  if (header === null) return false;
  return arrayIndex !== null
    ? header.isArrayTable && header.path.length === 1 && header.path[0] === section
    : !header.isArrayTable && header.path.length === 2 && header.path[0] === section && header.path[1] === id;
}

function findEntryHeaderLine(tomlText: string, section: string, id: string, arrayIndex: number | null): number | null {
  const lines = tomlText.split(/\r?\n/u);
  let seen = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (!isHeaderFor(lines[i] ?? "", section, id, arrayIndex)) continue;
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
): IssueLocation | null {
  const [section, id] = tomlPath;
  const source = origin.layer === "override" ? lookup.overrideSource : "orchestration-tables.toml";
  const text = origin.layer === "override" ? lookup.overrideToml : lookup.defaultsToml;
  if (source === null || text === null) return null;
  if (section === undefined || id === undefined) return { source, line: null };
  const writtenIn = origin.inheritedFrom ?? id;
  const effectivePath = [section, origin.arrayIndex !== null ? String(origin.arrayIndex) : writtenIn, ...tomlPath.slice(2)];
  const headerLine = findEntryHeaderLine(text, section, writtenIn, origin.arrayIndex);
  return {
    source, line: isRowFallback ? headerLine : (findDeepestFieldLine(text, effectivePath) ?? headerLine),
    ...(origin.inheritedFrom !== undefined ? { inheritedFrom: origin.inheritedFrom } : {}),
  };
}

function resolveEnvRoleSource(
  tomlPath: readonly string[],
  envOverrides: readonly EnvRoleOverrideEntry[],
): IssueLocation | null {
  const [section, id, field] = tomlPath;
  if (section !== "roles" || id === undefined || field === undefined) return null;
  const envMatch = envOverrides.find((entry) => entry.roleId === id && entry.field === field);
  return envMatch !== undefined ? { source: `env:${envMatch.envKey}`, line: null } : null;
}

function findFieldOrigin(tomlPath: readonly string[], origins: ReadonlyMap<string, MergedFieldOrigin>): MergedFieldOrigin | undefined {
  for (let depth = tomlPath.length; depth >= 3; depth -= 1) {
    const origin = origins.get(fieldOriginKey(...tomlPath.slice(0, depth)));
    if (origin !== undefined) return origin;
  }
  return undefined;
}

function resolveOriginSource(
  tomlPath: readonly string[],
  lookup: OrchestrationPathLookup,
): IssueLocation | null {
  const [section, id, field] = tomlPath;
  if (section === undefined || id === undefined) return null;
  if (field === undefined) {
    const singletonOrigin = lookup.fieldOrigins.get(rowOriginKey(section, id));
    if (singletonOrigin !== undefined) {
      const source = singletonOrigin.layer === "override" ? lookup.overrideSource : "orchestration-tables.toml";
      const text = singletonOrigin.layer === "override" ? lookup.overrideToml : lookup.defaultsToml;
      if (source === null || text === null) return null;
      return { source, line: findLineWithArrayFallback(text, tomlPath) };
    }
  }
  const fieldOrigin = findFieldOrigin(tomlPath, lookup.fieldOrigins);
  const origin = fieldOrigin ?? lookup.rowOrigins.get(rowOriginKey(section, id));
  return origin !== undefined ? lookupLineFromOrigin(tomlPath, origin, lookup, fieldOrigin === undefined) : null;
}

export function locateIssueSource(
  tomlPath: readonly string[],
  lookup: OrchestrationPathLookup,
): IssueLocation {
  const fromEnv = resolveEnvRoleSource(tomlPath, lookup.envOverrides);
  if (fromEnv !== null) return fromEnv;
  const fromOrigin = resolveOriginSource(tomlPath, lookup);
  if (fromOrigin !== null) return fromOrigin;
  if (lookup.overrideToml !== null && lookup.overrideSource !== null) {
    const overrideLine = findLineWithArrayFallback(lookup.overrideToml, tomlPath);
    if (overrideLine !== null) return { source: lookup.overrideSource, line: overrideLine };
  }
  const defaultsLine = findLineWithArrayFallback(lookup.defaultsToml, tomlPath) ?? findSectionHeaderLine(lookup.defaultsToml, tomlPath[0]);
  return { source: "orchestration-tables.toml", line: defaultsLine };
}
