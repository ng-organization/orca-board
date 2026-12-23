// 产品起的 Claude 角色都关掉「闲置就压」：随 --settings 给的设置里有 idleCompaction: false，别的 AI 程序不出现这一项。
// 角色从产品自带的角色表里取，表里加了角色这里自动跟上。
import { parseJson, type AiProgramEntry, type RoleEntry } from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  DEFAULT_ROLE_CHARTERS,
  getToolPolicyPreset,
  renderRoleLaunchAssets,
  type RenderRoleAssetsInput,
  type RenderedRoleLaunchAssets,
} from "./index.ts";

const ROLE_DIR = "/private/role";
const IDLE_COMPACTION = /idle[-_ ]?compaction/iu;
const HOOKS = {
  PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/private/role/guard" }] }],
  Stop: [{ hooks: [{ type: "command", command: "/private/role/on-stop" }] }],
};
const SettingsSchema = z.record(z.string(), z.unknown());

const builtin = await loadOrchestrationConfig();
const builtinIds = new Set(builtin.roles.map(({ id }) => id));

/** 每个内置角色都有一个继承它的自配角色，另有一个自己带章程的。 */
const extended = await loadOrchestrationConfig({
  localOverrideToml: [
    ...[...builtinIds].map((id) => `[roles.own_${id}]\nextends = "${id}"\n`),
    '[roles.own_charter]\nextends = "worker"\ncharter = "# Own Charter"\n',
  ].join("\n"),
});
const ownRoles = extended.roles.filter(({ id }) => !builtinIds.has(id));

const CUSTOM_PROGRAM: AiProgramEntry = {
  id: "my_tool", mode: "cli", defaultMachine: "m1", adapter: "custom", command: ["my-tool", "--model", "{model}"],
  modelVendorRules: { acme: "acme" }, statusReporting: "unknown",
};

function programOf(adapter: AiProgramEntry["adapter"]): AiProgramEntry {
  const program = [...builtin.aiPrograms, CUSTOM_PROGRAM].find((entry) => entry.adapter === adapter);
  if (program === undefined) throw new Error(`AI 程序表里没有 ${adapter}`);
  return program;
}

function launch(
  role: RoleEntry, adapter: AiProgramEntry["adapter"], model: string, extra: Partial<RenderRoleAssetsInput> = {},
): RenderedRoleLaunchAssets {
  const program = programOf(adapter);
  return renderRoleLaunchAssets({
    role: { ...role, aiProgram: program.id, invocation: program.mode, model },
    program, roleDirPath: ROLE_DIR, settingsFilePath: `${ROLE_DIR}/settings.json`, cwd: "/workspace/repo", ...extra,
  });
}

function claudeSettings(role: RoleEntry, extra: Partial<RenderRoleAssetsInput> = {}): z.infer<typeof SettingsSchema> {
  return parseJson(launch(role, "builtin:claude_code", "claude-opus-5-6", extra).settingsJson, SettingsSchema);
}

function expectedPermissions(role: RoleEntry): Readonly<Record<string, unknown>> {
  const { allow, deny } = getToolPolicyPreset(role.toolPolicy).claude;
  return { allow, deny, additionalDirectories: [ROLE_DIR] };
}

describe("用 Claude 起的角色都关掉闲置压缩", () => {
  it("有默认章程的内置角色都在下面要查的名单里", () => {
    expect([...builtinIds]).toEqual(expect.arrayContaining(Object.keys(DEFAULT_ROLE_CHARTERS)));
  });

  it.each(builtin.roles)("内置角色 $id：关掉闲置压缩，权限和给了的钩子一项不少", (role) => {
    const settings = claudeSettings(role, { claudeHooks: HOOKS });
    expect(settings["permissions"]).toEqual(expectedPermissions(role));
    expect(settings["hooks"]).toEqual(HOOKS);
    expect(settings).toHaveProperty("idleCompaction", false);
  });

  it.each(builtin.roles)("内置角色 $id：没给钩子也关掉闲置压缩，不多出钩子", (role) => {
    const settings = claudeSettings(role);
    expect(settings["permissions"]).toEqual(expectedPermissions(role));
    expect(settings).not.toHaveProperty("hooks");
    expect(settings).toHaveProperty("idleCompaction", false);
  });

  it("每个内置角色都有继承它的自配角色在下面要查的名单里", () => {
    expect(ownRoles).toHaveLength(builtinIds.size + 1);
  });

  it.each(ownRoles)("自配角色 $id（继承内置角色）：也关掉闲置压缩，权限一项不少", (role) => {
    const settings = claudeSettings(role);
    expect(settings["permissions"]).toEqual(expectedPermissions(role));
    expect(settings).toHaveProperty("idleCompaction", false);
  });
});

describe("别的 AI 程序不出现闲置压缩这一项", () => {
  it.each([
    { adapter: "builtin:agy", model: "gemini-4-neon-high" },
    { adapter: "builtin:codex", model: "gpt-5.5-codex" },
    { adapter: "builtin:gemini_app", model: "gemini-app-neon" },
    { adapter: "custom", model: "acme-coder-1" },
  ] as const)("$adapter：每个角色的设置、启动参数和环境变量里都没有", ({ adapter, model }) => {
    for (const role of [...builtin.roles, ...ownRoles]) {
      const { settingsJson, command, cliArgs, providerEnv } = launch(role, adapter, model);
      expect(parseJson(settingsJson, SettingsSchema), role.id).not.toEqual({});
      expect(JSON.stringify([settingsJson, command, cliArgs, providerEnv]), role.id).not.toMatch(IDLE_COMPACTION);
    }
  });
});
