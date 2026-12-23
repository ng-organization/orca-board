import { OrchestrationConfigError, type LoadedOrchestrationConfig } from "../config/orchestration-config.ts";
import { convertKeysToCamel, fieldOriginKey } from "../config/orchestration-merge.ts";
import { loadSettings, overrideFileInvalid, readOverrideText, type SettingsLoad } from "./orchestration-settings-load.ts";
import { loadPrivacyFilter, type SettingsPrivacyFilter } from "./orchestration-settings-private.ts";
import { asTable, configToToml, valueAt, type TomlTable } from "./orchestration-settings-tree.ts";
import type {
  OrchestrationRoleSettings,
  OrchestrationSettingChoices,
  OrchestrationSettingOrigin,
  OrchestrationSettingsOptions,
  OrchestrationSettingsReadResult,
  SettingPath,
} from "./orchestration-settings-types.ts";

type LoadedSettings = Extract<SettingsLoad, { readonly ok: true }>;

/** Computed by the loader from `extends`, so nobody can set it. */
const COMPUTED_ROLE_KEY = "root_role_id";

function listRoleSettings(tree: TomlTable, roleId: string): readonly { readonly path: SettingPath; readonly value: unknown }[] {
  const { fallbacks, ...own } = asTable(valueAt(tree, ["roles", roleId]));
  const rows: readonly (readonly [SettingPath, TomlTable])[] = [
    [["roles", roleId], own],
    ...Object.entries(asTable(fallbacks)).map(([id, row]) => [["roles", roleId, "fallbacks", id], asTable(row)] as const),
  ];
  return rows.flatMap(([prefix, row]) =>
    Object.entries(row).filter(([key]) => key !== COMPUTED_ROLE_KEY).map(([key, value]) => ({ path: [...prefix, key], value })));
}

/**
 * A field may be written in camelCase too, and then the loader uses whichever key comes last in the row. Default tables and parents
 * come first, so camelCase wins unless the usual spelling was only added after it.
 */
function effectiveOrigin(fieldOrigins: LoadedSettings["origins"]["fieldOrigins"], path: SettingPath): ReturnType<typeof fieldOrigins.get> {
  const [section = "", id = "", ...rest] = path;
  const camelRest = [...rest.slice(0, -1), ...Object.keys(convertKeysToCamel({ [rest.at(-1) ?? ""]: null }))];
  const camel = fieldOrigins.get(fieldOriginKey(section, id, ...camelRest));
  const usual = fieldOrigins.get(fieldOriginKey(...path));
  if (camel === undefined || usual === undefined) return usual ?? camel;
  const keys = [...fieldOrigins.keys()];
  // Compared in the role that wrote the camelCase key: what that role inherited came before it, what it lacks was added below it.
  const [usualKey, camelKey] = [rest, camelRest].map((field) => fieldOriginKey(section, camel.inheritedFrom ?? id, ...field));
  const usualThere = fieldOrigins.get(usualKey ?? "");
  if (usualThere === undefined) return usual;
  return usualThere.inheritedFrom === undefined && keys.indexOf(usualKey ?? "") > keys.indexOf(camelKey ?? "") ? usual : camel;
}

function originOf({ fieldOrigins, envOverrides }: LoadedSettings["origins"], path: SettingPath): OrchestrationSettingOrigin {
  const [, roleId, field] = path;
  const origin = effectiveOrigin(fieldOrigins, path);
  const usual = fieldOrigins.get(fieldOriginKey(...path));
  const isUsualSpelling = usual === undefined || origin === usual;
  if (path.length === 3 && isUsualSpelling && envOverrides.some((entry) => entry.roleId === roleId && entry.field === field)) {
    return { layer: "env", inheritedFrom: null };
  }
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

async function loadCurrent(options: OrchestrationSettingsOptions): Promise<SettingsLoad> {
  try {
    return await loadSettings(options, readOverrideText(options));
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
  const roles = current.config.roles.map((role): OrchestrationRoleSettings => ({
    id: hidePrivate.text(role.id),
    minModelTier: role.minModelTier ?? null,
    settings: listRoleSettings(tree, role.id).map(({ path, value }) => hidePrivate.setting({
      path, value, defaultValue: valueAt(defaults, path) ?? null, origin: hideOrigin(originOf(current.origins, path), hidePrivate),
    })),
  }));
  return { ok: true, version: current.config.version, roles, choices: await listChoices(shipped.config, current.config, hidePrivate) };
}
