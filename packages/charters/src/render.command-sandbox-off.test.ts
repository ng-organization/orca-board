// 验收测试（标准 1）：没带沙箱时，每个出厂角色用 Claude 起出来的设置、启动命令、章程文件跟加沙箱之前逐字一样。
// 下面把改前的样子整个写出来：键的先后、参数的先后、换行都算。权限清单和章程正文从它们唯一的那份来源取。
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { describe, expect, it } from "vitest";
import { buildRoleAgentName, getToolPolicyPreset, renderRoleLaunchAssets, resolveRoleCharterBundle } from "./index.ts";

const ROLE_DIR = "/tmp/orca-role.fake";
const SETTINGS = `${ROLE_DIR}/role-settings.json`;
const NOTE = "Act in the role defined by the charter in this system prompt.";
const ROLES = ["liaison", "dispatcher", "lead", "worker", "verifier", "researcher", "side_reviewer", "prototyper", "reviewer"];

describe("标准 1：开关关着、别的角色，渲染结果跟改前逐字一样", () => {
  it.each(ROLES)("%s", async (id) => {
    const config = await loadOrchestrationConfig();
    const role = config.roles.find((entry) => entry.id === id);
    const program = config.aiPrograms.find((entry) => entry.id === "claude_code");
    if (role === undefined || program === undefined) throw new Error(`默认表里没有 ${id} 或 claude_code`);

    const rendered = renderRoleLaunchAssets({ role, program, roleDirPath: ROLE_DIR, settingsFilePath: SETTINGS, cwd: "/srv/work" });

    const { allow, deny, tools, disallowedTools, permissionMode } = getToolPolicyPreset(role.toolPolicy).claude;
    const bundle = resolveRoleCharterBundle(role.id, role.charter, undefined, role.rootRoleId);
    const agentName = buildRoleAgentName(role.id);
    const settings = {
      permissions: { allow, deny, additionalDirectories: [ROLE_DIR] },
      idleCompaction: false,
    };
    const agents = {
      [agentName]: { description: NOTE, prompt: NOTE, tools, ...(disallowedTools.length > 0 ? { disallowedTools } : {}) },
    };
    expect(rendered.settingsJson).toBe(`${JSON.stringify(settings, null, 2)}\n`);
    expect(rendered.command).toEqual([
      "claude", "--agents", JSON.stringify(agents), "--agent", agentName,
      "--append-system-prompt-file", `${ROLE_DIR}/role-charter.md`, "--model", role.model,
      "--permission-mode", permissionMode, "--settings", SETTINGS,
    ]);
    expect(rendered.files.map((file) => file.content)).toEqual([`${bundle.commonRules}\n\n${bundle.roleCharter}\n`]);
    expect(rendered.files[0]?.content).not.toContain("# Command Sandbox");
  });
});
