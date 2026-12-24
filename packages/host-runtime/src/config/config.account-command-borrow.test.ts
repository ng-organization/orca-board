// 读配置时就查借号：开了 allow_borrow_expiring 的角色（含备选），有可借且适配这个程序的换号账号、
// 命令第一个词对不上换号工具会起的程序，读配置直接失败。
import { describe, expect, it } from "vitest";
import { OrchestrationConfigError, loadOrchestrationConfig, type OrchestrationConfigIssue } from "../index.ts";

const block = (header: string, ...lines: readonly string[]): string => [header, ...lines, ""].join("\n");
const WRONG = block("[ai_programs.agy]", 'model_check_command = ["my-tool", "models"]');
const OWN = block("[[account_bindings]]", 'machine_id = "m1"', 'account_alias = "acct-own"', 'adapter = "custom"', 'command = "acct-run"');
const lent = (lendable: boolean): string => block(
  "[[account_bindings]]", 'machine_id = "box2-core-id"', 'account_alias = "acct-lent"', 'adapter = "agy_swap"', 'account_ref = "2"',
  `lendable = ${String(lendable)}`,
);
const worker = (...lines: readonly string[]): string =>
  block("[roles.worker]", 'ai_program = "agy"', 'model = "gemini-4-neon-high"', 'account_alias = "acct-own"', ...lines);

async function load(...blocks: readonly string[]): Promise<readonly OrchestrationConfigIssue[]> {
  try {
    await loadOrchestrationConfig({ localOverrideToml: blocks.join("\n"), localOverridePath: "/virtual/orca/orchestration.toml" });
  } catch (error: unknown) {
    if (error instanceof OrchestrationConfigError) return error.issues;
    throw error;
  }
  return [];
}

describe("借得到的换号账号也查", () => {
  it.each([
    { name: "主配置开了借号", role: worker("allow_borrow_expiring = true") },
    { name: "只有备选开了借号", role: worker() + block("[roles.worker.fallbacks.sonnet_claude_code]", "allow_borrow_expiring = true", 'ai_program = "agy"', 'model = "gemini-4-neon-high"', 'account_alias = "acct-own"') },
  ])("$name", async ({ role }) => {
    const issues = await load(WRONG, role, OWN, lent(true));
    expect(issues.map((issue) => issue.path)).toEqual(["ai_programs.agy.model_check_command"]);
    expect(issues[0]?.line).toBe(2);
    expect(issues[0]?.message).toContain("acct-lent");
  });

  it.each([
    { name: "角色没开借号", role: worker(), lendable: true },
    { name: "那个号不外借", role: worker("allow_borrow_expiring = true"), lendable: false },
  ])("照旧能用：$name", async ({ role, lendable }) => {
    expect(await load(WRONG, role, OWN, lent(lendable))).toEqual([]);
  });
});
