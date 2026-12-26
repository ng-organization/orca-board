// #1366 验收测试（三）：子角色写同名备选、只换 AI 程序不写账号时，不带父角色那条备选的账号（账号只绑在一个程序上）。
import { resolveRoleCandidates } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { loadOrchestrationConfig } from "../config/orchestration-config.ts";
import {
  OrchestrationConfigError, type LoadedOrchestrationConfig, type OrchestrationConfigIssue,
} from "../index.ts";
import { expandRoleInheritance } from "./role-expansion.ts";

/** 父角色 worker 的备选 sonnet_agy（程序 agy）带两个账号；子角色 worker_complex 用同名备选覆盖几项。返回两边这条备选实际生效的账号。 */
async function accountsOf(childLines: readonly string[]): Promise<{ readonly parent: unknown; readonly child: unknown }> {
  const config = await loadOrchestrationConfig({
    localOverridePath: "override.toml",
    localOverrideToml: [
      "[roles.worker.fallbacks.sonnet_agy]", 'account_alias = ["acct-a", "acct-b"]',
      "[roles.worker_complex.fallbacks.sonnet_agy]", ...childLines,
    ].join("\n"),
  });
  const effective = (id: string): unknown => {
    const role = config.roles.find((entry) => entry.id === id);
    if (role === undefined) throw new Error(`role ${id} not loaded`);
    return resolveRoleCandidates(role).find(({ fallback }) => fallback?.id === "sonnet_agy")?.role.accountAlias;
  };
  return { parent: effective("worker"), child: effective("worker_complex") };
}

const PARENT_ACCOUNTS = ["acct-a", "acct-b"];

it.each([
  { to: "claude_code", lines: ['ai_program = "claude_code"', 'model = "claude-sonnet-5-5"'] },
  { to: "gemini_app（最多一个号，带上父备选的两个号会整份加载失败）", lines: ['ai_program = "gemini_app"', 'invocation = "gemini_app"', 'model = "gemini-app-neon"'] },
])("#1366 标准8：子角色同名备选只换程序到 $to 时不带父备选的账号，父角色自己的不变", async ({ lines }) => {
  expect(await accountsOf(lines)).toEqual({ parent: PARENT_ACCOUNTS, child: undefined });
});

it.each([
  { label: "没换程序时照旧沿用父备选的账号", lines: ["order = 7"], child: PARENT_ACCOUNTS },
  { label: "换了程序又自己写了账号时用自己写的", lines: ['ai_program = "claude_code"', 'model = "claude-sonnet-5-5"', 'account_alias = "acct-c"'], child: "acct-c" },
])("#1366 标准8：$label", async ({ lines, child }) => {
  expect(await accountsOf(lines)).toEqual({ parent: PARENT_ACCOUNTS, child });
});

it("父备选未写 ai_program 时按主配置程序判断：子角色同名备选换程序丢弃账号，写回同程序保留账号", () => {
  const rows = {
    parent_role: {
      ai_program: "agy",
      fallbacks: {
        inherited_prog: { order: 1, account_alias: ["acct-a", "acct-b"] },
        kept_same_prog: { order: 2, account_alias: ["acct-a", "acct-b"] },
      },
    },
    child_role: {
      extends: "parent_role",
      fallbacks: {
        inherited_prog: { order: 1, ai_program: "claude_code" },
        kept_same_prog: { order: 2, ai_program: "agy" },
      },
    },
  };
  const expanded = expandRoleInheritance({ rows, fieldOrigins: new Map(), rowOrigins: new Map() });
  expect(expanded.rows["parent_role"]?.["fallbacks"]).toMatchObject({
    inherited_prog: { account_alias: ["acct-a", "acct-b"] },
    kept_same_prog: { account_alias: ["acct-a", "acct-b"] },
  });
  expect(expanded.rows["child_role"]?.["fallbacks"]).toMatchObject({
    kept_same_prog: { account_alias: ["acct-a", "acct-b"] },
  });
  const childFallbacks: unknown = expanded.rows["child_role"]?.["fallbacks"];
  const changed: unknown = typeof childFallbacks === "object" && childFallbacks !== null ? Reflect.get(childFallbacks, "inherited_prog") : undefined;
  expect(typeof changed === "object" && changed !== null ? Reflect.get(changed, "account_alias") : undefined).toBeUndefined();
});

// 验收测试：`command_sandbox` 开关能开在谁身上（标准 2，和标准 9 里「给 read_only 一起开、别的角色也能开、旁审跟着开」）。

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
