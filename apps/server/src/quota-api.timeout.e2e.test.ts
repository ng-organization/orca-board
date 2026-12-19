// 验收测试：#770（#738 额度页 4/5）第 3 条里「超时」那几项。超时最短只能配 3 秒（[quota] timeout_seconds 下限），
// 先成功再超时要真等两轮，超过集成测试的 5 秒时限，按仓库惯例（*.timeout.e2e.test.ts）放 e2e。
// 只看外面看得到的：真起后台，经 HTTP 调 GET /quota；假命令卡住不退、还起了一个也不退的子进程，
// 超时后看这两个进程是不是都没了、别的程序是不是照常、之前成功过的是不是保留旧数据并标 stale: true。
import { afterEach, describe, expect, it } from "vitest";
import { accountIds, groupOf } from "./quota-api-read-test-fixture.ts";
import {
  cleanupQuotaApi,
  listQuota,
  startQuotaServer,
  waitForGone,
  writeClaudeAndAgyCommands,
} from "./quota-api-test-fixture.ts";
import { ACCOUNTS_TOML } from "./quota-tool-output-test-fixture.ts";

afterEach(cleanupQuotaApi);

const TIMEOUT_TOML = `${ACCOUNTS_TOML}\n[quota]\ntimeout_seconds = 3\n`;
/** 超时后给「SIGTERM → 宽限期 → SIGKILL」留的时间。 */
const KILL_WAIT_MS = 6_000;

describe("#770 第 3 条 超时", () => {
  it("#770 第 3 条 claude_code 的命令超时：它和它起的子进程都被终止、不残留，agy 照常返回", async () => {
    const commands = writeClaudeAndAgyCommands();
    commands.claude_code.setPlan({ stdout: "", hang: true });
    const { server } = await startQuotaServer({ commands, extraToml: TIMEOUT_TOML });
    const body = await listQuota(server);
    expect(groupOf(body, "claude_code")).toMatchObject({ status: "unavailable" });
    expect(groupOf(body, "agy")).toMatchObject({ status: "ok" });
    expect(accountIds(groupOf(body, "agy"))).toEqual(["1", "2", "3"]);
    expect(commands.claude_code.pids()).toHaveLength(2);
    expect(await waitForGone(commands.claude_code.pids(), KILL_WAIT_MS)).toEqual([]);
  });

  it("#770 第 3 条 claude_code 先成功过、再刷新时超时：保留旧数据并标 stale: true，进程不残留", async () => {
    const commands = writeClaudeAndAgyCommands();
    const { server, clock } = await startQuotaServer({ commands, extraToml: TIMEOUT_TOML });
    const before = groupOf(await listQuota(server), "claude_code");

    commands.claude_code.setPlan({ stdout: "", hang: true });
    clock.advanceSeconds(200);
    const after = await listQuota(server, { refresh: true });
    const claude = groupOf(after, "claude_code");
    expect(claude["stale"]).toBe(true);
    expect(accountIds(claude)).toEqual(accountIds(before));
    expect(groupOf(after, "agy")).toMatchObject({ status: "ok" });
    expect(await waitForGone(commands.claude_code.pids(), KILL_WAIT_MS)).toEqual([]);
  });
});
