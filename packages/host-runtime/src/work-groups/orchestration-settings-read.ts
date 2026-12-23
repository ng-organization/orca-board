import { OrchestrationConfigError, type LoadedOrchestrationConfig } from "../config/orchestration-config.ts";
import { fieldOriginKey } from "../config/orchestration-merge.ts";
import { loadSettings, overrideFileInvalid, readOverrideText, type SettingsLoad } from "./orchestration-settings-load.ts";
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

function originOf({ fieldOrigins, envOverrides }: LoadedSettings["origins"], path: SettingPath): OrchestrationSettingOrigin {
  const [, roleId, field] = path;
  if (path.length === 3 && envOverrides.some((entry) => entry.roleId === roleId && entry.field === field)) {
    return { layer: "env", inheritedFrom: null };
  }
  const origin = fieldOrigins.get(fieldOriginKey(...path));
  return { layer: origin?.layer ?? "defaults", inheritedFrom: origin?.inheritedFrom ?? null };
}

async function listChoices(shipped: LoadedOrchestrationConfig, current: LoadedOrchestrationConfig): Promise<OrchestrationSettingChoices> {
  const { isAccountBindingCompatibleWithProgram, normalizeRoleAccountAliases, resolveRoleCandidates } = await import("@orca-board/contract");
  const candidates = current.roles.flatMap(resolveRoleCandidates);
  const models = [...shipped.roles.flatMap(resolveRoleCandidates), ...candidates].map(({ role }) => role.model);
  const aliases = [
    ...current.accountBindings.map((binding) => binding.accountAlias),
    ...current.roles.flatMap((role) => [role, ...(role.fallbacks ?? [])]).flatMap((row) => normalizeRoleAccountAliases(row.accountAlias)),
  ];
  return {
    aiPrograms: current.aiPrograms.map((program) => program.id),
    models: [...new Set(models)],
    accounts: [...new Set(aliases)].map((alias) => {
      const bindings = current.accountBindings.filter((binding) => binding.accountAlias === alias);
      const usable = current.aiPrograms.filter((program) => bindings.some((binding) => isAccountBindingCompatibleWithProgram(binding, program)));
      return { alias, aiPrograms: usable.map((program) => program.id) };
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
  const roles = current.config.roles.map((role): OrchestrationRoleSettings => ({
    id: role.id,
    minModelTier: role.minModelTier ?? null,
    settings: listRoleSettings(tree, role.id).map(({ path, value }) => ({
      path, value, defaultValue: valueAt(defaults, path) ?? null, origin: originOf(current.origins, path),
    })),
  }));
  return { ok: true, version: current.config.version, roles, choices: await listChoices(shipped.config, current.config) };
}
