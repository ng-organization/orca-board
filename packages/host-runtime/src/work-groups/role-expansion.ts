import {
  convertKeysToCamel,
  fieldOriginKey,
  isPlainObject,
  type EnvRoleOverrideEntry,
  type MergedFieldOrigin,
  type MergedSectionResult,
} from "../config/orchestration-merge.ts";
import { mergeConfigRecords } from "../config/toml-merge.ts";

type Row = Record<string, unknown>;

const FALLBACKS_HINT = "Declare each fallback as [roles.<role>.fallbacks.<id>] with its own order.";

interface RoleExpansionIssue {
  readonly path: readonly string[];
  readonly message: string;
  readonly hint: string;
}

export interface ExpandedRoles {
  /** Role rows with `extends` resolved; `fallbacks` stays keyed by fallback id. */
  readonly rows: Record<string, Row>;
  readonly fieldOrigins: ReadonlyMap<string, MergedFieldOrigin>;
  readonly issues: readonly RoleExpansionIssue[];
}

function omitKeys(row: Readonly<Row>, keys: readonly string[]): Row {
  return Object.fromEntries(Object.entries(row).filter(([key]) => !keys.includes(key)));
}

function isRemoval(fallback: unknown): boolean {
  return isPlainObject(fallback) && fallback["remove"] === true;
}

/**
 * Merges a local role patch over the default row. A removed fallback is kept as a bare `remove = true` marker:
 * the parent's fallbacks are not known until `extends` is expanded, which is where the marker takes effect.
 * Writing the fallback again in a later layer cancels the marker.
 */
export function mergeRoleRow(base: Row, patch: Row): Row {
  const merged = mergeConfigRecords(base, patch);
  const fallbacks = merged["fallbacks"];
  const patched = patch["fallbacks"];
  if (!isPlainObject(fallbacks) || !isPlainObject(patched)) return merged;
  const settled: Row = { ...fallbacks };
  for (const [id, fallbackPatch] of Object.entries(patched)) {
    const fallback = fallbacks[id];
    if (!isPlainObject(fallback) || !isPlainObject(fallbackPatch)) continue;
    if (isRemoval(fallbackPatch)) settled[id] = { remove: true };
    else if (fallbackPatch["remove"] === undefined) settled[id] = omitKeys(fallback, ["remove"]);
  }
  return { ...merged, fallbacks: settled };
}

function checkComputedTier(row: Readonly<Row>, path: readonly string[], label: string): RoleExpansionIssue[] {
  return ["model_tier", "modelTier"].filter((name) => Object.hasOwn(row, name)).map((key) => ({
    path: [...path, key], message: `${label} must not declare ${key}`,
    hint: "The tier is computed from model and [model_tiers]; remove this key.",
  }));
}

function checkRoleRow(id: string, row: Readonly<Row>): RoleExpansionIssue[] {
  const issues: RoleExpansionIssue[] = [];
  for (const key of ["root_role_id", "rootRoleId"].filter((name) => Object.hasOwn(row, name))) {
    issues.push({
      path: ["roles", id, key], message: `role "${id}" must not declare ${key}`,
      hint: "The root role is computed from extends; remove this key.",
    });
  }
  issues.push(...checkComputedTier(row, ["roles", id], `role "${id}"`));
  const fallbacks = row["fallbacks"];
  if (fallbacks === undefined) return issues;
  if (!isPlainObject(fallbacks)) {
    return [...issues, { path: ["roles", id, "fallbacks"], message: `role "${id}" fallbacks must be tables keyed by fallback id`, hint: FALLBACKS_HINT }];
  }
  for (const [fallbackId, fallback] of Object.entries(fallbacks)) {
    const path = ["roles", id, "fallbacks", fallbackId];
    if (!isPlainObject(fallback)) {
      issues.push({ path, message: `role "${id}" fallback "${fallbackId}" must be a table`, hint: FALLBACKS_HINT });
    } else if (Object.hasOwn(fallback, "id")) {
      issues.push({ path: [...path, "id"], message: `role "${id}" fallback "${fallbackId}" must not set id`, hint: "The table name is the fallback id; remove this key." });
    } else {
      issues.push(...checkComputedTier(fallback, path, `role "${id}" fallback "${fallbackId}"`));
    }
  }
  return issues;
}

/** Checks that every `extends` names an existing role and that no chain loops back on itself (one issue per loop). */
function checkExtendsChains(rows: Readonly<Record<string, Row>>): RoleExpansionIssue[] {
  const issues: RoleExpansionIssue[] = [];
  const settled = new Set<string>();
  for (const start of Object.keys(rows)) {
    const chain: string[] = [];
    let current = start;
    while (!settled.has(current)) {
      chain.push(current);
      const parent: unknown = rows[current]?.["extends"];
      const path = ["roles", current, "extends"];
      if (parent === undefined) break;
      if (typeof parent !== "string" || !Object.hasOwn(rows, parent)) {
        issues.push({ path, message: `role "${current}" extends unknown role ${JSON.stringify(parent)}`, hint: "Set extends to the id of a role that exists after local overrides are applied." });
        break;
      }
      if (chain.includes(parent)) {
        const loop = [...chain.slice(chain.indexOf(parent)), parent].join(" -> ");
        issues.push({ path, message: `extends cycle: ${loop}`, hint: "Remove extends from one of these roles." });
        break;
      }
      current = parent;
    }
    for (const id of chain) settled.add(id);
  }
  return issues;
}

/** An alias is bound to one account tool per device, so whoever switches the AI program drops the accounts it would inherit. */
function inheritedKeysToDrop(parentProgram: unknown, own: Readonly<Row>): readonly string[] {
  return own["ai_program"] !== undefined && own["ai_program"] !== parentProgram ? ["account_alias"] : [];
}

function inheritFallbacks(parent: Readonly<Row> | null, own: unknown): Row {
  const inherited = parent?.["fallbacks"];
  const result: Row = isPlainObject(inherited) ? { ...inherited } : {};
  for (const [id, fallback] of Object.entries(isPlainObject(own) ? own : {})) {
    if (isRemoval(fallback)) {
      Reflect.deleteProperty(result, id);
      continue;
    }
    const base = result[id];
    const row = isPlainObject(fallback) ? fallback : {};
    const kept = row["remove"] === false ? omitKeys(row, ["remove"]) : row;
    // A fallback that names no program runs the main config's one.
    result[id] = isPlainObject(base)
      ? mergeConfigRecords(omitKeys(base, inheritedKeysToDrop(base["ai_program"] ?? parent?.["ai_program"], kept)), kept)
      : kept;
  }
  return result;
}

/** Forgets where a removed fallback was written, so nothing written later under the same id is traced back to it. */
function dropRemovedOrigins(origins: Map<string, MergedFieldOrigin>, id: string, row: Readonly<Row>): void {
  const own = row["fallbacks"];
  for (const [fallbackId, fallback] of Object.entries(isPlainObject(own) ? own : {})) {
    if (!isRemoval(fallback)) continue;
    const removed = fieldOriginKey("roles", id, "fallbacks", fallbackId);
    for (const key of [...origins.keys()]) {
      if (key === removed || key.startsWith(`${removed}\0`)) origins.delete(key);
    }
  }
}

/** Copies the parent's field origins to the child for every field the child does not write, naming the role that does. */
function inheritOrigins(origins: Map<string, MergedFieldOrigin>, id: string, parentId: string, ownRow: Readonly<Row>): void {
  const prefix = `${fieldOriginKey("roles", parentId)}\0`;
  const own = ownRow["fallbacks"];
  const removed = Object.entries(isPlainObject(own) ? own : {})
    .filter(([, fallback]) => isRemoval(fallback))
    .map(([fallbackId]) => fieldOriginKey("fallbacks", fallbackId));
  for (const [key, origin] of [...origins]) {
    if (!key.startsWith(prefix)) continue;
    const field = key.slice(prefix.length);
    const childKey = fieldOriginKey("roles", id, field);
    if (origins.has(childKey) || removed.some((gone) => field === gone || field.startsWith(`${gone}\0`))) continue;
    origins.set(childKey, { ...origin, inheritedFrom: origin.inheritedFrom ?? parentId });
  }
}

/** Expands `extends` top-down. Must run on the fully merged rows, before environment overrides are applied. */
export function expandRoleInheritance(merged: MergedSectionResult): ExpandedRoles {
  const fieldOrigins = new Map(merged.fieldOrigins);
  const issues = [
    ...Object.entries(merged.rows).flatMap(([id, row]) => checkRoleRow(id, row)),
    ...checkExtendsChains(merged.rows),
  ];
  if (issues.length > 0) return { rows: merged.rows, fieldOrigins, issues };

  for (const [id, row] of Object.entries(merged.rows)) dropRemovedOrigins(fieldOrigins, id, row);
  const expanded = new Map<string, Row>();
  const expand = (id: string): Row => {
    const done = expanded.get(id);
    if (done !== undefined) return done;
    const own = merged.rows[id] ?? {};
    const parentId = own["extends"];
    const parent = typeof parentId === "string" ? expand(parentId) : null;
    const row: Row = {
      ...(parent !== null ? omitKeys(parent, ["id", ...inheritedKeysToDrop(parent["ai_program"], own)]) : {}),
      ...omitKeys(own, ["extends"]),
      fallbacks: inheritFallbacks(parent, own["fallbacks"]),
      root_role_id: parent?.["root_role_id"] ?? id,
    };
    row["kind"] ??= "work_group";
    // A side role is not a reviewer, so deriving one from the reviewer does not turn its sandbox switch on.
    if (row["kind"] === "side" && !Object.hasOwn(own, "command_sandbox")) delete row["command_sandbox"];
    if (typeof parentId === "string" && parent !== null) {
      if (row["kind"] !== parent["kind"]) {
        issues.push({
          path: ["roles", id, "kind"], message: `role "${id}" cannot change kind through extends (role "${parentId}" is "${String(parent["kind"])}")`,
          hint: "Remove kind here, or declare a separate role without extends.",
        });
      }
      inheritOrigins(fieldOrigins, id, parentId, own);
    }
    expanded.set(id, row);
    return row;
  };
  const rows = Object.fromEntries(Object.keys(merged.rows).map((id) => [id, expand(id)]));
  return { rows, fieldOrigins, issues };
}

/** Turns the keyed `fallbacks` table of an expanded role into the camelCase array the contract schema expects. */
export function fallbacksToArray(row: Readonly<Row>): { readonly ids: readonly string[]; readonly items: readonly Row[] } {
  const entries = Object.entries(isPlainObject(row["fallbacks"]) ? row["fallbacks"] : {});
  const items = entries.map(([id, fallback]): Row => {
    const item = convertKeysToCamel(isPlainObject(fallback) ? fallback : {});
    const when = item["when"];
    return { id, ...item, ...(isPlainObject(when) ? { when: convertKeysToCamel(when) } : {}) };
  });
  return { ids: entries.map(([id]) => id), items };
}

const ROLE_ENV_FIELDS: readonly { readonly suffix: string; readonly field: string }[] = [
  { suffix: "AI_PROGRAM", field: "ai_program" },
  { suffix: "MODEL", field: "model" },
  { suffix: "MACHINE", field: "machine" },
  { suffix: "ACCOUNT", field: "account_alias" },
];

/** Applies `ORCA_ROLE_<ROLE>_*` to the main config of the named roles only, in place. */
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
