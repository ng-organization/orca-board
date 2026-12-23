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

function valueToToml(value: unknown): unknown {
  if (Array.isArray(value)) {
    if (value.length === 0 || value.some((row) => rowId(row) === null)) return value.map(valueToToml);
    return Object.fromEntries(value.map((row: unknown) => {
      const { id, ...fields } = isPlainObject(row) ? row : {};
      return [id, valueToToml(fields)];
    }));
  }
  return isPlainObject(value) ? tableToToml(value, false) : value;
}

function tableToToml(table: Readonly<TomlTable>, isSection: boolean): TomlTable {
  return Object.fromEntries(
    Object.entries(table).filter(([, value]) => value !== undefined).map(([key, value]) => [toTomlKey(key, isSection), valueToToml(value)]),
  );
}

/** The loaded config written the way TOML spells it: snake_case keys, rows with an id keyed by that id. */
export function configToToml(config: object): TomlTable {
  return tableToToml({ ...config }, true);
}

export function asTable(value: unknown): TomlTable {
  return isPlainObject(value) ? value : {};
}

/** Child of a table, or the row with that id when the section is written as `[[section]]`. */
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

/** Removes the value and every table left empty by that; `undefined` when nothing at all is left. */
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

export function isSameValue(a: unknown, b: unknown): boolean {
  return canonicalJson(a ?? null) === canonicalJson(b ?? null);
}

/**
 * Finds the item an error path such as `roles.lead.model` names inside a document. Names may contain dots, so the text is
 * matched against the keys that are really there. Rows of `[[section]]` come back as their index, as line lookup expects.
 */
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
