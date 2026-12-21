// 验收测试：#1019（#1014 子单 1）AC2 / AC3 的 HTTP 部分。只看外面看得到的：真起后台（临时 ORCA_HOME），
// 经 HTTP 调 GET /quota，看每个程序分组上的 recommendedTool 是否跟着 defaults.toml 与本地 config.toml 走，
// 以及没配 providers.*.quota_command 时三家都 not_configured、PATH 最前面的同名假程序一个都没被执行。夹具见 quota-api-test-fixture.ts。
import { QUOTA_PROVIDERS, type QuotaProvider } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { groupOf } from "./quota-api-read-test-fixture.ts";
import { cleanupQuotaApi, installPathTrap, listQuota, startQuotaServer } from "./quota-api-test-fixture.ts";

afterEach(cleanupQuotaApi);

const CLAUDE_SWAP = { toolName: "claude-swap", installCommand: "uv tool install claude-swap" } as const;

async function recommendedTools(extraToml: string): Promise<Record<QuotaProvider, unknown>> {
  const { server } = await startQuotaServer({ extraToml });
  const body = await listQuota(server);
  return {
    claude_code: groupOf(body, "claude_code")["recommendedTool"],
    agy: groupOf(body, "agy")["recommendedTool"],
    codex: groupOf(body, "codex")["recommendedTool"],
  };
}

describe("#1019 AC2 GET /quota 的 recommendedTool 跟着三层配置走", () => {
  it("AC2：只有仓库默认配置时，claude_code 推荐 claude-swap 及其安装命令，agy 与 codex 为 null", async () => {
    expect(await recommendedTools("")).toEqual({ claude_code: CLAUDE_SWAP, agy: null, codex: null });
  });

  it("AC2：本地 config.toml 覆盖 [quota_tools.claude_code].install_command 后，recommendedTool.installCommand 随之变化", async () => {
    const toml = ["[quota_tools.claude_code]", 'install_command = "pipx install claude-swap"'].join("\n");
    const tools = await recommendedTools(toml);
    expect(tools.claude_code).toEqual({ toolName: "claude-swap", installCommand: "pipx install claude-swap" });
    expect(tools.agy).toBeNull();
    expect(tools.codex).toBeNull();
  });

  it("AC2：本地 config.toml 新增 [quota_tools.codex]（tool_name + install_command）后，codex 返回对应推荐工具", async () => {
    const toml = [
      "[quota_tools.codex]",
      'tool_name = "codex-quota-example"',
      'install_command = "npm install -g codex-quota-example"',
    ].join("\n");
    const tools = await recommendedTools(toml);
    expect(tools.codex).toEqual({ toolName: "codex-quota-example", installCommand: "npm install -g codex-quota-example" });
    expect(tools.claude_code).toEqual(CLAUDE_SWAP);
    expect(tools.agy).toBeNull();
  });
});

describe("#1019 AC3 未配 quota_command 时不派生进程", () => {
  it("AC3：带着默认 [quota_tools] 但未配 providers.*.quota_command 时，GET /quota 三家都 not_configured，且不执行任何外部命令", async () => {
    const trap = installPathTrap(["cswap", "agy-swap", "claude-swap", "uv", "codex", "security"]);
    const { server, clock } = await startQuotaServer({});
    trap.reset();
    const first = await listQuota(server);
    clock.advanceSeconds(31);
    const refreshed = await listQuota(server, { refresh: true });
    for (const body of [first, refreshed]) {
      for (const provider of QUOTA_PROVIDERS) {
        expect(groupOf(body, provider), provider).toMatchObject({
          status: "unavailable",
          unavailableReason: "not_configured",
          accounts: [],
        });
      }
    }
    expect(groupOf(first, "claude_code")["recommendedTool"]).toEqual(CLAUDE_SWAP);
    expect(trap.hits()).toBe(0);
  });
});
