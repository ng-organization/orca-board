// 验收测试：#770（#738 额度页 4/5）第 5 条。只看外面看得到的：真起后台，经 HTTP 调 GET /quota（quota.list），
// 不带凭证 / 乱写的凭证 / AI 角色的凭证 / 交办人凭证各调一次。夹具见 quota-api-test-fixture.ts。
import {
  ListQuotaOutputSchema,
  LOCAL_MACHINE_CODE,
  RemoteRepoProjectIdSchema,
  parseJson,
} from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { cleanupQuotaApi, requestQuota, startQuotaServer, writeFakeQuotaCommand } from "./quota-api-test-fixture.ts";
import { ACCOUNTS_TOML, cswapFleetStdout } from "./quota-tool-output-test-fixture.ts";

afterEach(cleanupQuotaApi);

async function startWithClaude(): Promise<{ readonly server: Awaited<ReturnType<typeof startQuotaServer>>["server"]; readonly calls: () => number }> {
  const command = writeFakeQuotaCommand("claude-quota-fake", { stdout: cswapFleetStdout() });
  const { server } = await startQuotaServer({ commands: { claude_code: command }, extraToml: ACCOUNTS_TOML });
  return { server, calls: () => command.calls() };
}

describe("#770 第 5 条 GET /quota 只给交办人", () => {
  it("#770 第 5 条 不带凭证返回 401、乱写的 bearer 也是 401，都不执行查额度命令", async () => {
    const { server, calls } = await startWithClaude();
    expect((await requestQuota(server, { token: null })).status).toBe(401);
    expect((await requestQuota(server, { token: "not-a-real-token-770" })).status).toBe(401);
    expect((await requestQuota(server, { token: null, refresh: true })).status).toBe(401);
    expect(calls()).toBe(0);
  });

  it("#770 第 5 条 AI 角色的凭证被拒（403），不执行查额度命令", async () => {
    const { server, calls } = await startWithClaude();
    const roleToken = server.authService.issueCredential({
      kind: "role",
      role: "liaison",
      machineCode: LOCAL_MACHINE_CODE,
      projectId: RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567"),
      workGroupId: null,
      issueNumber: null,
    }).token;
    expect((await requestQuota(server, { token: roleToken })).status).toBe(403);
    expect(calls()).toBe(0);
  });

  it("#770 第 5 条 交办人 bearer 凭证返回 200，输出通过 ListQuotaOutputSchema", async () => {
    const { server, calls } = await startWithClaude();
    const reply = await requestQuota(server);
    expect(reply.status, reply.text).toBe(200);
    const parsed = ListQuotaOutputSchema.safeParse(parseJson(reply.text, z.unknown()));
    expect(parsed.error?.issues ?? []).toEqual([]);
    expect(parsed.data?.providers.map((group) => group.provider)).toContain("claude_code");
    expect(calls()).toBe(1);
  });
});
