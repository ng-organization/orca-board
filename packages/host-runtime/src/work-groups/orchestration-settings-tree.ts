import { canonicalJson, isPlainObject, mapIssuePathToTomlPath } from "../config/orchestration-merge.ts";
import type { SettingPath } from "./orchestration-settings-types.ts";

export type TomlTable = Record<string, unknown>;

const NO_ROW_IDS = { idsBySection: {}, fallbackIdsByRole: {} };

function toTomlKey(key: string, isSection: boolean): string {
  return mapIssuePathToTomlPath(isSection ? [key] : ["", key], NO_ROW_IDS).at(-1) ?? key;
}

function rowId(row: unknown): string | null {
  return isPlainObject(row) && typeof row["id"] === "string" ? row["id"] : null;
}

function valueToToml(value: unknown, depth: "section" | "row" | "inner row"): unknown {
  if (Array.isArray(value)) {
    if (value.length === 0 || value.some((row) => rowId(row) === null)) return value;
    const rowDepth = depth === "section" ? "row" : "inner row";
    return Object.fromEntries(value.map((row: unknown) => {
      const { id, ...fields } = asTable(row);
      return [id, rowToToml(fields, rowDepth)];
    }));
  }
  return isPlainObject(value) && depth !== "row" ? rowToToml(value, depth === "section" ? "row" : depth) : value;
}

function rowToToml(row: Readonly<TomlTable>, depth: "row" | "inner row"): TomlTable {
  return Object.fromEntries(
    Object.entries(row).filter(([, value]) => value !== undefined).map(([key, value]) => [toTomlKey(key, false), valueToToml(value, depth)]),
  );
}

export function configToToml(config: object): TomlTable {
  return Object.fromEntries(Object.entries(config).map(([key, value]) => [toTomlKey(key, true), valueToToml(value, "section")]));
}

export function asTable(value: unknown): TomlTable {
  return isPlainObject(value) ? value : {};
}

function childOf(node: unknown, key: string): unknown {
  if (Array.isArray(node)) return node.find((row) => rowId(row) === key);
  return isPlainObject(node) && Object.hasOwn(node, key) ? node[key] : undefined;
}

export function valueAt(node: unknown, path: SettingPath): unknown {
  return path.reduce(childOf, node);
}

export function withValueAt(node: unknown, path: SettingPath, value: unknown): unknown {
  const [key, ...rest] = path;
  if (key === undefined) return value;
  if (!Array.isArray(node)) return { ...asTable(node), [key]: withValueAt(childOf(node, key), rest, value) };
  const rows: readonly unknown[] = node;
  const index = rows.findIndex((row) => rowId(row) === key);
  return index < 0 ? [...rows, withValueAt({ id: key }, rest, value)] : rows.with(index, withValueAt(rows[index], rest, value));
}

export function withoutValueAt(node: unknown, path: SettingPath): unknown {
  const [key, ...rest] = path;
  if (key === undefined) return undefined;
  const child = childOf(node, key);
  if (child === undefined) return node;
  const kept = withoutValueAt(child, rest);
  if (Array.isArray(node)) {
    const isEmptyRow = !isPlainObject(kept) || Object.keys(kept).every((name) => name === "id");
    const rows = node.flatMap((row: unknown) => (row !== child ? [row] : isEmptyRow ? [] : [kept]));
    return rows.length > 0 ? rows : undefined;
  }
  const others = Object.entries(asTable(node)).filter(([name]) => name !== key);
  if (kept === undefined && others.length === 0) return undefined;
  return kept === undefined ? Object.fromEntries(others) : { ...asTable(node), [key]: kept };
}

interface FieldTable {
  readonly path: SettingPath;
  readonly writtenPath: readonly string[];
  readonly fields: TomlTable;
}

function childTable({ path, writtenPath, fields }: FieldTable, ...keys: readonly string[]): FieldTable {
  return { path: [...path, ...keys], writtenPath: [...writtenPath, ...keys], fields: asTable(valueAt(fields, keys)) };
}

function fieldTablesOf(section: string, content: unknown): readonly FieldTable[] {
  if (Array.isArray(content)) {
    return content.flatMap((row: unknown, index) =>
      rowTables({ path: [section, rowId(row) ?? String(index)], writtenPath: [section, String(index)], fields: asTable(row) }));
  }
  const whole = { path: [section], writtenPath: [section], fields: asTable(content) };
  const single = Object.fromEntries(Object.entries(whole.fields).filter(([, value]) => !isPlainObject(value)));
  const rowIds = Object.keys(whole.fields).filter((id) => !Object.hasOwn(single, id));
  return [{ ...whole, fields: single }, ...rowIds.flatMap((id) => rowTables(childTable(whole, id)))];
}

function rowTables(row: FieldTable): readonly FieldTable[] {
  const fallbackIds = row.path[0] === "roles" ? Object.keys(asTable(row.fields["fallbacks"])) : [];
  return [row, ...fallbackIds.flatMap((id) => {
    const fallback = childTable(row, "fallbacks", id);
    return [fallback, childTable(fallback, "when")];
  })];
}

export function findCamelCaseFields(doc: TomlTable): readonly (Omit<FieldTable, "fields"> & {
  readonly tomlKey: string;
  readonly isWrittenTwice: boolean;
})[] {
  return Object.entries(doc).flatMap(([section, content]) => fieldTablesOf(section, content)).flatMap(({ path, writtenPath, fields }) =>
    Object.keys(fields).flatMap((key) => {
      const tomlKey = toTomlKey(key, false);
      if (tomlKey === key || tomlKey.startsWith("_")) return [];
      return [{ path: [...path, key], writtenPath: [...writtenPath, key], tomlKey, isWrittenTwice: Object.hasOwn(fields, tomlKey) }];
    }));
}

export function isSameValue(a: unknown, b: unknown): boolean {
  return canonicalJson(a ?? null) === canonicalJson(b ?? null);
}

export function findWrittenPath(node: unknown, dottedPath: string): readonly string[] | null {
  if (dottedPath === "") return [];
  const children: readonly (readonly [name: string, segment: string, child: unknown])[] = Array.isArray(node)
    ? node.map((row: unknown, index) => [rowId(row) ?? String(index), String(index), row])
    : Object.entries(asTable(node)).map(([key, child]) => [key, key, child]);
  for (const [name, segment, child] of children) {
    if (dottedPath !== name && !dottedPath.startsWith(`${name}.`)) continue;
    const rest = findWrittenPath(child, dottedPath.slice(name.length + 1));
    if (rest !== null) return [segment, ...rest];
  }
  return null;
}
