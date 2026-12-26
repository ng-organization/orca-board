import { readFileSync } from "node:fs";
import { resolveRoleCandidates } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import {
  ORCHESTRATION_DEFAULTS_TOML_PATH,
  loadOrchestrationConfig,
  type LoadedOrchestrationConfig,
} from "../config/orchestration-config.ts";
import { loadAsStartup, makeSettingsDirs, removeSettingsDirs, type SettingsDirs } from "./orchestration-settings-test-fixture.ts";
import {
  readOrchestrationSettings,
  type OrchestrationSettingsOptions,
  type OrchestrationSettingsReadResult,
} from "./orchestration-settings.ts";

type SettingsView = Extract<OrchestrationSettingsReadResult, { readonly ok: true }>;
type Setting = SettingsView["roles"][number]["settings"][number];

const OVERRIDE = `
[roles.lead]
effort = "high"

[roles.worker]
account_alias = ["acct-agy", "acct-mixed"]

[roles.scout]
layer = 2
display_name = "Scout"
summary = "Looks around."
invocation = "cli"
ai_program = "agy"
model = "gemini-4-neon-high"
min_model_tier = "medium"
account_alias = "acct-unbound"
tool_policy = "read_only"

[roles.scout.fallbacks.second]
order = 1
when = { peer_vendor_is = { role = "worker", vendor = "anthropic" } }
model = "gemini-4-carbon-high"

[roles.scout_deep]
extends = "scout"
display_name = "Scout (deep)"

[roles.scout_deep.fallbacks.second]
model = "claude-opus-5-5"

[roles.scout_deeper]
extends = "scout_deep"
ai_program = "claude_code"

[[account_bindings]]
machine_id = "m1"
account_alias = "acct-claude"
adapter = "cswap"
account_ref = "slot-a"

[[account_bindings]]
machine_id = "m1"
account_alias = "acct-agy"
adapter = "agy_swap"
account_ref = "slot-b"

[[account_bindings]]
machine_id = "m1"
account_alias = "acct-mixed"
adapter = "cswap"
account_ref = "slot-c"

[[account_bindings]]
machine_id = "dev-box"
account_alias = "acct-mixed"
adapter = "agy_swap"
account_ref = "slot-d"

[[account_bindings]]
machine_id = "m1"
account_alias = "acct-plain"
adapter = "default"
`;

const shippedToml = readFileSync(ORCHESTRATION_DEFAULTS_TOML_PATH, "utf8");

afterEach(removeSettingsDirs);

async function readOk(dirs: SettingsDirs, options: Partial<OrchestrationSettingsOptions> = {}): Promise<SettingsView> {
  const result = await readOrchestrationSettings({ configDir: dirs.configDir, stateDir: dirs.stateDir, ...options });
  if (!result.ok) throw new Error(`expected settings, got ${result.code}`);
  return result;
}

function settingOf(view: SettingsView, ...path: readonly string[]): Setting {
  const found = view.roles.flatMap((role) => role.settings).find((item) => item.path.join("\0") === path.join("\0"));
  if (found === undefined) throw new Error(`setting ${path.join(".")} not listed`);
  return found;
}

const snake = (key: string): string => key.replace(/[A-Z]/gu, (ch) => `_${ch.toLowerCase()}`);

function toTomlShape(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, inner]) => [snake(key), toTomlShape(inner)]));
}

function flattenRoles(config: LoadedOrchestrationConfig): Readonly<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const add = (prefix: readonly string[], row: object, skip: readonly string[]): void => {
    for (const [key, value] of Object.entries(row)) {
      if (!skip.includes(key) && value !== undefined) out[[...prefix, snake(key)].join(" > ")] = toTomlShape(value);
    }
  };
  for (const role of config.roles) {
    add(["roles", role.id], role, ["id", "rootRoleId", "modelTier", "fallbacks"]);
    for (const fallback of role.fallbacks ?? []) add(["roles", role.id, "fallbacks", fallback.id], fallback, ["id", "modelTier"]);
  }
  return out;
}

function flattenView(view: SettingsView, field: "value" | "defaultValue"): Readonly<Record<string, unknown>> {
  return Object.fromEntries(view.roles.flatMap((role) => role.settings).map((item) => [item.path.join(" > "), item[field]]));
}

const modelsOf = (config: LoadedOrchestrationConfig): readonly string[] =>
  config.roles.flatMap((role) => resolveRoleCandidates(role).map((candidate) => candidate.role.model));

describe("标准 1：看到的每一项，值和来源都跟真正起角色时用的一致", () => {
  it("标准 1：每个角色每一项的值跟启动时加载出来的一样，一项不多一项不少，版本号也一样", async () => {
    const dirs = makeSettingsDirs(OVERRIDE);
    const [view, started] = [await readOk(dirs), await loadAsStartup(dirs)];
    expect(flattenView(view, "value")).toEqual(flattenRoles(started));
    expect(view.roles.map((role) => role.id)).toEqual(started.roles.map((role) => role.id));
    expect(view.version).toBe(started.version);
  });

  it("标准 1：默认值是没有本机覆盖文件时的值，那时没有的项是 null", async () => {
    const view = await readOk(makeSettingsDirs(OVERRIDE));
    const shipped = flattenRoles(await loadOrchestrationConfig());
    const defaults = flattenView(view, "defaultValue");
    expect(defaults).toEqual(Object.fromEntries(Object.keys(defaults).map((key) => [key, shipped[key] ?? null])));
    expect(settingOf(view, "roles", "lead", "effort")).toMatchObject({ value: "high", defaultValue: null });
  });

  it("标准 1：没有覆盖文件时，每一项都来自默认表，值就是默认值", async () => {
    const view = await readOk(makeSettingsDirs());
    expect(flattenView(view, "value")).toEqual(flattenRoles(await loadOrchestrationConfig()));
    expect(flattenView(view, "defaultValue")).toEqual(flattenView(view, "value"));
    expect(new Set(view.roles.flatMap((role) => role.settings).map((item) => item.origin.layer))).toEqual(new Set(["defaults"]));
  });
});

describe("标准 1：每一项来自哪一层", () => {
  it("标准 1：来源分得清默认表、本机覆盖文件和继承，继承写明真正写着这一项的角色", async () => {
    const view = await readOk(makeSettingsDirs(OVERRIDE));
    const originOf = (...path: readonly string[]): string => {
      const { layer, inheritedFrom } = settingOf(view, "roles", ...path).origin;
      return inheritedFrom === null ? layer : `${layer} < ${inheritedFrom}`;
    };
    expect({
      leadModel: originOf("lead", "model"),
      leadEffort: originOf("lead", "effort"),
      childPolicy: originOf("worker_complex", "tool_policy"),
      childAccounts: originOf("worker_complex", "account_alias"),
      ownModel: originOf("scout", "model"),
      filledIn: originOf("scout", "can_spawn_children"),
      deepName: originOf("scout_deep", "display_name"),
      deepModel: originOf("scout_deep", "model"),
      deeperModel: originOf("scout_deeper", "model"),
      deeperName: originOf("scout_deeper", "display_name"),
      fallbackModel: originOf("scout_deep", "fallbacks", "second", "model"),
      fallbackOrder: originOf("scout_deep", "fallbacks", "second", "order"),
    }).toEqual({
      leadModel: "defaults",
      leadEffort: "override",
      childPolicy: "defaults < worker",
      childAccounts: "override < worker",
      ownModel: "override",
      filledIn: "defaults",
      deepName: "override",
      deepModel: "override < scout",
      deeperModel: "override < scout",
      deeperName: "override < scout_deep",
      fallbackModel: "override",
      fallbackOrder: "override < scout",
    });
  });

  it("标准 1：起角色时认的环境变量也照实显示，不说成是默认表的", async () => {
    const env = { ORCA_ROLE_LEAD_MODEL: "claude-opus-5-5" };
    const view = await readOk(makeSettingsDirs(), { env });
    expect(settingOf(view, "roles", "lead", "model")).toMatchObject({ value: "claude-opus-5-5", origin: { layer: "env", inheritedFrom: null } });
    expect(view.version).toBe((await loadOrchestrationConfig({ env })).version);
  });

  it("标准 1：默认表里多一个角色，不改这里的函数也看得到", async () => {
    const defaultsToml = `${shippedToml}\n[roles.night_worker]\nextends = "worker"\ndisplay_name = "Night worker"\n`;
    const view = await readOk(makeSettingsDirs(), { defaultsToml });
    expect(settingOf(view, "roles", "night_worker", "display_name")).toEqual({
      path: ["roles", "night_worker", "display_name"], value: "Night worker", defaultValue: "Night worker",
      origin: { layer: "defaults", inheritedFrom: null },
    });
  });
});

describe("标准 1：驼峰写法的来源", () => {
  it.each([
    ["display_name", "min_model_tier"],
    ["displayName", "minModelTier"],
  ])("标准 1：覆盖文件里写成 %s、%s 的项，来源说是本机覆盖文件", async (displayName, minModelTier) => {
    const view = await readOk(makeSettingsDirs(`[roles.lead]\n${displayName} = "本机改的"\n\n[roles.worker]\n${minModelTier} = "light"\n`));
    const origin = { layer: "override", inheritedFrom: null };
    expect(settingOf(view, "roles", "lead", "display_name")).toMatchObject({ value: "本机改的", origin });
    expect(settingOf(view, "roles", "worker", "min_model_tier")).toMatchObject({ value: "light", origin });
  });

  it("标准 1：父角色用驼峰写法、子角色跟着变了的项，来源写明是从父角色来的", async () => {
    const dirs = makeSettingsDirs(`[roles.worker]\nminModelTier = "light"\n`);
    const [view, started] = [await readOk(dirs), await loadAsStartup(dirs)];
    expect(started.roles.find((role) => role.id === "worker_complex")?.minModelTier).toBe("light");
    expect(settingOf(view, "roles", "worker_complex", "min_model_tier"))
      .toMatchObject({ value: "light", defaultValue: "medium", origin: { layer: "override", inheritedFrom: "worker" } });
  });
});

describe("标准 1：能选的东西", () => {
  it("标准 1：能选的 AI 程序、模型和各角色的最低档位，跟加载出来的一致", async () => {
    const defaultsToml = `${shippedToml}\n[roles.night_worker]\nextends = "worker"\nmodel = "claude-haiku-4-5"\n`;
    const dirs = makeSettingsDirs(`${OVERRIDE}\n[roles.night_worker]\nmodel = "claude-opus-4-8"\n`);
    const view = await readOk(dirs, { defaultsToml });
    const started = await loadOrchestrationConfig({ defaultsToml, localOverridePath: dirs.overrideFile });
    const shipped = await loadOrchestrationConfig({ defaultsToml });
    expect(view.choices.models).toEqual(expect.arrayContaining(["claude-haiku-4-5", "claude-opus-4-8"]));
    expect([...view.choices.aiPrograms].sort()).toEqual(started.aiPrograms.map((program) => program.id).sort());
    expect([...view.choices.models].sort()).toEqual([...new Set([...modelsOf(shipped), ...modelsOf(started)])].sort());
    expect(Object.fromEntries(view.roles.map((role) => [role.id, role.minModelTier]))).toEqual(
      Object.fromEntries(started.roles.map((role) => [role.id, role.minModelTier ?? null])),
    );
  });

  it("标准 1：每个账号写明能配哪些 AI 程序，没绑定的一个都不能配", async () => {
    const dirs = makeSettingsDirs(OVERRIDE);
    const [view, started] = [await readOk(dirs), await loadAsStartup(dirs)];
    const programsOn = (...adapters: readonly string[]): readonly string[] =>
      started.aiPrograms.filter((program) => adapters.includes(program.adapter)).map((program) => program.id).sort();
    expect(Object.fromEntries(view.choices.accounts.map((account) => [account.alias, [...account.aiPrograms].sort()]))).toEqual({
      "acct-claude": programsOn("builtin:claude_code"),
      "acct-agy": programsOn("builtin:agy"),
      "acct-mixed": programsOn("builtin:claude_code", "builtin:agy"),
      "acct-plain": started.aiPrograms.map((program) => program.id).sort(),
      "acct-unbound": [],
    });
    expect(view.choices.accounts).toHaveLength(5);
  });
});
