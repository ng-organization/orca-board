import { readFileSync } from "node:fs";
import {
  ORCHESTRATION_DEFAULTS_TOML_PATH,
  ORCHESTRATION_OVERRIDE_FILE_NAME,
  OrchestrationConfigError,
  type LoadedOrchestrationConfig,
} from "../config/orchestration-config.ts";
import { convertKeysToCamel, fieldOriginKey } from "../config/orchestration-merge.ts";
import { mergeSectionOrThrow, parseTomlOrThrow } from "../config/orchestration-source.ts";
import { loadSettings, overrideFileInvalid, readOverrideText, type SettingsLoad } from "./orchestration-settings-load.ts";
import { loadPrivacyFilter, type SettingsPrivacyFilter } from "./orchestration-settings-private.ts";
import { asTable, configToToml, valueAt, type TomlTable } from "./orchestration-settings-tree.ts";
import { applyRoleEnvOverrides, expandRoleInheritance, mergeRoleRow } from "./role-expansion.ts";
import type {
  OrchestrationRoleSettings,
  OrchestrationSettingChoices,
  OrchestrationSettingOrigin,
  OrchestrationSettingsOptions,
  OrchestrationSettingsReadResult,
  SettingPath,
} from "./orchestration-settings-types.ts";

type LoadedSettings = Extract<SettingsLoad, { readonly ok: true }>;

/** Computed by the loader (from `extends`, and from the model with `[model_tiers]`), so nobody can set them. */
const COMPUTED_KEYS: ReadonlySet<string> = new Set(["root_role_id", "model_tier"]);

function listRoleSettings(tree: TomlTable, roleId: string): readonly { readonly path: SettingPath; readonly value: unknown }[] {
  const { fallbacks, ...own } = asTable(valueAt(tree, ["roles", roleId]));
  const rows: readonly (readonly [SettingPath, TomlTable])[] = [
    [["roles", roleId], own],
    ...Object.entries(asTable(fallbacks)).map(([id, row]) => [["roles", roleId, "fallbacks", id], asTable(row)] as const),
  ];
  return rows.flatMap(([prefix, row]) =>
    Object.entries(row).filter(([key]) => !COMPUTED_KEYS.has(key)).map(([key, value]) => ({ path: [...prefix, key], value })));
}

/**
 * The role rows as the loader had them, built by its own steps, for the one thing the origins do not say: the order of the keys.
 * Only for text the loader has already accepted.
 */
function writtenRoleRows(options: OrchestrationSettingsOptions, overrideText: string | null): TomlTable {
  const defaultsText = options.defaultsToml ?? readFileSync(ORCHESTRATION_DEFAULTS_TOML_PATH, "utf8");
  const defaults = parseTomlOrThrow("orchestration-tables.toml", defaultsText);
  const override = parseTomlOrThrow(ORCHESTRATION_OVERRIDE_FILE_NAME, overrideText ?? "");
  const merged = mergeSectionOrThrow(
    "roles", defaults["roles"], override["roles"], ORCHESTRATION_OVERRIDE_FILE_NAME, overrideText, defaultsText, mergeRoleRow,
  );
  const { rows } = expandRoleInheritance(merged);
  applyRoleEnvOverrides(rows, options.env ?? {});
  return rows;
}

function camelName(key: string): string {
  return Object.keys(convertKeysToCamel({ [key]: null }))[0] ?? key;
}

/** A field may be written in camelCase too, and then the loader uses whichever of the two spellings stands last in the row. */
function writtenKey(row: TomlTable, field: string): string {
  return Object.keys(row).findLast((key) => camelName(key) === camelName(field)) ?? field;
}

function originOf({ fieldOrigins, envOverrides }: LoadedSettings["origins"], rows: TomlTable, path: SettingPath): OrchestrationSettingOrigin {
  const [, roleId] = path;
  const key = writtenKey(asTable(valueAt(rows, path.slice(1, -1))), path.at(-1) ?? "");
  if (path.length === 3 && envOverrides.some((entry) => entry.roleId === roleId && entry.field === key)) {
    return { layer: "env", inheritedFrom: null };
  }
  const origin = fieldOrigins.get(fieldOriginKey(...path.slice(0, -1), key));
  return { layer: origin?.layer ?? "defaults", inheritedFrom: origin?.inheritedFrom ?? null };
}

function hideOrigin(origin: OrchestrationSettingOrigin, hidePrivate: SettingsPrivacyFilter): OrchestrationSettingOrigin {
  return { ...origin, inheritedFrom: origin.inheritedFrom === null ? null : hidePrivate.text(origin.inheritedFrom) };
}

async function listChoices(
  shipped: LoadedOrchestrationConfig, current: LoadedOrchestrationConfig, hidePrivate: SettingsPrivacyFilter,
): Promise<OrchestrationSettingChoices> {
  const withoutPrivate = (names: readonly string[]): string[] => [...new Set(names)].filter((name) => hidePrivate.text(name) === name);
  const { isAccountBindingCompatibleWithProgram, normalizeRoleAccountAliases, resolveRoleCandidates } = await import("@orca-board/contract");
  const candidates = current.roles.flatMap(resolveRoleCandidates);
  const models = [...shipped.roles.flatMap(resolveRoleCandidates), ...candidates].map(({ role }) => role.model);
  const aliases = [
    ...current.accountBindings.map((binding) => binding.accountAlias),
    ...current.roles.flatMap((role) => [role, ...(role.fallbacks ?? [])]).flatMap((row) => normalizeRoleAccountAliases(row.accountAlias)),
  ];
  return {
    aiPrograms: withoutPrivate(current.aiPrograms.map((program) => program.id)),
    models: withoutPrivate(models),
    accounts: withoutPrivate(aliases).map((alias) => {
      const bindings = current.accountBindings.filter((binding) => binding.accountAlias === alias);
      const usable = current.aiPrograms.filter((program) => bindings.some((binding) => isAccountBindingCompatibleWithProgram(binding, program)));
      return { alias, aiPrograms: withoutPrivate(usable.map((program) => program.id)) };
    }),
  };
}

type CurrentSettings = (LoadedSettings & { readonly text: string | null }) | Exclude<SettingsLoad, LoadedSettings>;

async function loadCurrent(options: OrchestrationSettingsOptions): Promise<CurrentSettings> {
  try {
    const text = readOverrideText(options);
    const loaded = await loadSettings(options, text);
    return loaded.ok ? { ...loaded, text } : loaded;
  } catch (err: unknown) {
    if (err instanceof OrchestrationConfigError) return { ok: false, issues: err.issues };
    throw err;
  }
}

export async function readOrchestrationSettings(options: OrchestrationSettingsOptions): Promise<OrchestrationSettingsReadResult> {
  const current = await loadCurrent(options);
  if (!current.ok) return overrideFileInvalid(current.issues);
  const shipped = await loadSettings({ ...options, env: {} }, null);
  if (!shipped.ok) return overrideFileInvalid(shipped.issues);
  const [tree, defaults] = [configToToml(current.config), configToToml(shipped.config)];
  const hidePrivate = await loadPrivacyFilter();
  const rows = writtenRoleRows(options, current.text);
  const roles = current.config.roles.map((role): OrchestrationRoleSettings => ({
    id: hidePrivate.text(role.id),
    minModelTier: role.minModelTier ?? null,
    settings: listRoleSettings(tree, role.id).map(({ path, value }) => hidePrivate.setting({
      path, value, defaultValue: valueAt(defaults, path) ?? null, origin: hideOrigin(originOf(current.origins, rows, path), hidePrivate),
    })),
  }));
  return { ok: true, version: current.config.version, roles, choices: await listChoices(shipped.config, current.config, hidePrivate) };
}
