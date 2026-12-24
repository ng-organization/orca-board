// 验收测试：`command_sandbox` 开关能开在谁身上（标准 2，和标准 9 里「给 read_only 一起开、别的角色也能开、旁审跟着开」）。
import { describe, expect, it } from "vitest";
import {
  OrchestrationConfigError, loadOrchestrationConfig, type LoadedOrchestrationConfig, type OrchestrationConfigIssue,
} from "../index.ts";
import { expandRoleInheritance } from "../work-groups/role-expansion.ts";

const LOCAL = "/virtual/command-sandbox/orchestration.toml";
const ON = "command_sandbox = true";

function block(header: string, ...lines: readonly string[]): string {
  return [header, ...lines].join("\n");
}

function load(...blocks: readonly string[]): Promise<LoadedOrchestrationConfig> {
  return loadOrchestrationConfig({ localOverrideToml: `${blocks.join("\n\n")}\n`, localOverridePath: LOCAL });
}

async function issuesOf(...blocks: readonly string[]): Promise<readonly OrchestrationConfigIssue[]> {
  try {
    await load(...blocks);
  } catch (error: unknown) {
    if (error instanceof OrchestrationConfigError) return error.issues;
    throw error;
  }
  return [];
}

function switchOf(config: LoadedOrchestrationConfig, id: string): unknown {
  const role = config.roles.find((entry) => entry.id === id);
  if (role === undefined) throw new Error(`加载结果里没有角色 ${id}`);
  return Reflect.get(role, "commandSandbox") ?? false;
}

/** 这个角色的开关那一项报了什么：报在哪一行，说没说出是哪个角色、哪一项、只有谁能开。 */
function refusalOf(issues: readonly OrchestrationConfigIssue[], role: string): readonly Readonly<Record<string, unknown>>[] {
  return issues.filter((issue) => issue.path === `roles.${role}.command_sandbox`).map((issue) => {
    const said = `${issue.message} ${issue.hint}`;
    return {
      line: issue.line, source: issue.source,
      namesRole: said.includes(role), namesSwitch: said.includes("command_sandbox"), namesReviewer: said.includes("reviewer"),
    };
  });
}

/** 正好报一条，在写开关的那一行。 */
const REFUSED = [{ line: 2, source: LOCAL, namesRole: true, namesSwitch: true, namesReviewer: true }];

describe("出厂与审查", () => {
  it("出厂先关着", async () => {
    expect(switchOf(await load(), "reviewer")).toBe(false);
  });

  it("审查能开，备选跟着角色走；别的角色照旧是关的", async () => {
    const config = await load(block("[roles.reviewer]", ON));
    expect(switchOf(config, "reviewer")).toBe(true);
    expect(config.roles.filter((role) => role.id !== "reviewer").map((role) => switchOf(config, role.id)))
      .not.toContain(true);
  });

  it("从审查派生的：继承得到，自己写也行，再派生一层还行", async () => {
    const inherited = await load(
      block("[roles.reviewer]", ON),
      block("[roles.rv_child]", 'extends = "reviewer"', 'display_name = "Child"'),
      block("[roles.rv_grandchild]", 'extends = "rv_child"', 'display_name = "Grandchild"'),
    );
    expect([switchOf(inherited, "rv_child"), switchOf(inherited, "rv_grandchild")]).toEqual([true, true]);
    const own = await load(block("[roles.rv_child]", 'extends = "reviewer"', 'display_name = "Child"', ON));
    expect([switchOf(own, "rv_child"), switchOf(own, "reviewer")]).toEqual([true, false]);
  });
});

describe("别的角色写了就报错", () => {
  it.each(["liaison", "dispatcher", "lead", "worker", "verifier", "researcher", "side_reviewer", "prototyper"])(
    "%s", async (role) => {
      expect(refusalOf(await issuesOf(block(`[roles.${role}]`, ON)), role)).toEqual(REFUSED);
    },
  );

  it("自己新建、权限也是 read_only 的角色，不是从审查派生就不行", async () => {
    const issues = await issuesOf(block(
      "[roles.looks_like_reviewer]", ON, "layer = 2", 'display_name = "Probe"', 'summary = "Probe."',
      'invocation = "cli"', 'ai_program = "claude_code"', 'model = "claude-opus-5-5"', 'tool_policy = "read_only"',
    ));
    expect(refusalOf(issues, "looks_like_reviewer")).toEqual(REFUSED);
  });

  it("备选里写这一项报错", async () => {
    const issues = await issuesOf(block("[roles.reviewer.fallbacks.neon_agy]", ON));
    expect(issues.map((issue) => issue.line)).toContain(2);
  });
});

describe("自带的旁审不算审查", () => {
  it("就算让它从审查派生，这一项也不继承", () => {
    const rows = {
      reviewer: { command_sandbox: true, kind: "work_group" },
      side_reviewer: { extends: "reviewer", kind: "side" },
      rv_child: { extends: "reviewer" },
    };
    const expanded = expandRoleInheritance({ rows, fieldOrigins: new Map(), rowOrigins: new Map() });
    expect(expanded.rows["side_reviewer"]?.["command_sandbox"] ?? false).toBe(false);
    expect(expanded.rows["rv_child"]?.["command_sandbox"]).toBe(true);
  });
});
