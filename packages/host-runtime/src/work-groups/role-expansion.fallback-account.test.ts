// #1366 验收测试（三）：子角色写同名备选、只换 AI 程序不写账号时，不带父角色那条备选的账号（账号只绑在一个程序上）。
import { resolveRoleCandidates } from "@orca-board/contract";
import { expect, it } from "vitest";
import { loadOrchestrationConfig } from "../config/orchestration-config.ts";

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
