// 验收测试：#770（#738 额度页 4/5）第 3 条（超时那几项在 quota-api.timeout.e2e.test.ts，要真等超时，放 e2e 的时限里）。
// 只看外面看得到的：真起后台，经 HTTP 调 GET /quota；某个程序的假命令不存在 / 非零退出 / 吐非法 JSON，
// 看别的程序是不是照常返回、这个程序之前成功过时是不是保留旧数据并标 stale: true。
// 「没配命令就不起任何进程」用 PATH 最前面的同名假程序当陷阱查。夹具见 quota-api-test-fixture.ts。
import { QUOTA_PROVIDERS } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { accountIds, groupOf, listAt, rec, type Rec } from "./quota-api-read-test-fixture.ts";
import {
  cleanupQuotaApi,
  installPathTrap,
  listQuota,
  startQuotaServer,
  writeClaudeAndAgyCommands,
  type FakeQuotaCommand,
} from "./quota-api-test-fixture.ts";
import { ACCOUNTS_TOML, BAD_JSON_STDOUT } from "./quota-tool-output-test-fixture.ts";

afterEach(cleanupQuotaApi);

const FAILURES: ReadonlyArray<{ readonly label: string; readonly breakCommand: (command: FakeQuotaCommand) => void }> = [
  {
    label: "不存在",
    breakCommand: (command) => {
      command.remove();
    },
  },
  {
    label: "非零退出",
    breakCommand: (command) => {
      command.setPlan({ stdout: "", exitCode: 3 });
    },
  },
  {
    label: "输出非法 JSON",
    breakCommand: (command) => {
      command.setPlan({ stdout: BAD_JSON_STDOUT });
    },
  },
];

/** 每个号的窗口（拿来比「保留的是不是上次的旧数据」）。 */
function windowsById(group: Rec): Record<string, unknown> {
  const accounts = listAt(group, "accounts").map(rec);
  return Object.fromEntries(
    accounts.map((account) => [
      String(account["accountId"]),
      { fiveHour: account["fiveHour"], sevenDay: account["sevenDay"], extraPools: account["extraPools"] },
    ]),
  );
}

describe("#770 第 3 条 没配命令", () => {
  it("#770 第 3 条 没配 quota_command 的程序返回 unavailable（not_configured），且不派生任何进程", async () => {
    const trap = installPathTrap(["cswap", "agy-swap", "codex", "security"]);
    const { server } = await startQuotaServer({ extraToml: ACCOUNTS_TOML });
    trap.reset();
    const body = await listQuota(server);
    for (const provider of QUOTA_PROVIDERS) {
      expect(groupOf(body, provider), provider).toMatchObject({ status: "unavailable", unavailableReason: "not_configured", accounts: [] });
    }
    expect(trap.hits()).toBe(0);
  });

  it("#770 第 3 条 配了别的程序时，没配的 codex 照样 not_configured", async () => {
    const commands = writeClaudeAndAgyCommands();
    const { server } = await startQuotaServer({ commands, extraToml: ACCOUNTS_TOML });
    const body = await listQuota(server);
    expect(groupOf(body, "codex")).toMatchObject({ status: "unavailable", unavailableReason: "not_configured", accounts: [] });
    expect(groupOf(body, "agy")).toMatchObject({ status: "ok" });
  });
});

describe("#770 第 3 条 单个程序出错不连累别的", () => {
  it.each(FAILURES)("#770 第 3 条 claude_code 的命令「$label」时，它标查不到，agy 照常返回", async ({ breakCommand }) => {
    const commands = writeClaudeAndAgyCommands();
    breakCommand(commands.claude_code);
    const { server } = await startQuotaServer({ commands, extraToml: ACCOUNTS_TOML });
    const body = await listQuota(server);
    const claude = groupOf(body, "claude_code");
    expect(claude).toMatchObject({ status: "unavailable" });
    expect(claude["unavailableReason"]).not.toBeNull();
    expect(groupOf(body, "agy")).toMatchObject({ status: "ok" });
    expect(accountIds(groupOf(body, "agy"))).toEqual(["1", "2", "3"]);
  });

  it.each(FAILURES)("#770 第 3 条 claude_code 先成功过、再刷新时命令「$label」：保留旧数据并标 stale: true，agy 照常", async ({ breakCommand }) => {
    const commands = writeClaudeAndAgyCommands();
    const { server, clock } = await startQuotaServer({ commands, extraToml: ACCOUNTS_TOML });
    const before = groupOf(await listQuota(server), "claude_code");
    expect(before["stale"]).not.toBe(true);

    breakCommand(commands.claude_code);
    clock.advanceSeconds(200);
    const after = await listQuota(server, { refresh: true });
    expect(commands.agy.calls()).toBe(2);
    const claude = groupOf(after, "claude_code");
    expect(claude["stale"]).toBe(true);
    expect(windowsById(claude)).toEqual(windowsById(before));
    expect(groupOf(after, "agy")).toMatchObject({ status: "ok" });
    expect(groupOf(after, "agy")["stale"]).not.toBe(true);
  });
});
