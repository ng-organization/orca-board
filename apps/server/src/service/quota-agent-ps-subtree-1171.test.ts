// 验收测试：#1171 第 2 条（额度归属层，与平台无关）。没打 orca.account 标签的本地 agy 终端走第二级进程树归属：
// 本机进程表用真的 listPosixSubtreeProcesses 从终端根 PID 往下收（命令执行换成 ps-table-1171-test-fixture.ts 的假 ps / pgrep：
// pgrep -P 退出码 1 或报错，ps 表里有「根 → agy-swap 包装 → agy」），额度服务用真的 createQuotaService，
// 查额度命令是一段吐 agy-swap list --json 的 node 小脚本（runningInstances[].pid 是 agy 的 PID）。
// quota.forAgent（resolveAgentQuota）须回 matched 与该模型对应池的 5 小时 / 7 天窗口：跑 claude-* 读第三方池，跑 gemini-* 读主池；
// 回包里没有邮箱和本机路径。经 HTTP、真进程树的版本见 header-quota-ps-subtree-1171.integration.test.ts。
import {
  AgentIdSchema, GetAgentQuotaOutputSchema, LOCAL_MACHINE_CODE, findQuotaLeakViolations, type GetAgentQuotaOutput,
} from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { QUOTA_CONFIG_DEFAULTS } from "../adapters/config-schema.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { listPosixSubtreeProcesses } from "../adapters/process-subtree.ts";
import { TREE, fakeRunner, type PgrepMode } from "../adapters/ps-table-1171-test-fixture.ts";
import { resolveAgentQuota, type AgentQuotaRuntimeView } from "./quota-agent.ts";
import { createQuotaService } from "./quota-service.ts";

const RESETS_AT = "2026-12-22T18:00:00Z";
const LEAK_EMAIL = "agy-owner-1171@example.test";
const LEAK_CWD = "/Users/leak-1171/secret-repo";
const bucket = (usedPct: number): Readonly<Record<string, unknown>> => ({ usedPct, resetsAt: RESETS_AT });

/** agy-swap list --json：1 号是全局 active 且用得很满（认不出时绝不能拿它猜）；7 号主池 5% / 30%、第三方池 10% / 85%；agy 进程归 7 号。 */
function agySwapStdout(): string {
  const account = (number: number, usage: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> => ({
    number, email: LEAK_EMAIL, alias: "Leak Person 1171", active: number === 1, usageStatus: "ok", usage, usageAgeSeconds: 60, models: ["gemini-4-neon-high"],
  });
  return JSON.stringify({
    schemaVersion: 1, activeAccountNumber: 1, backend: "file",
    accounts: [
      account(1, { "gemini-5h": bucket(90), "gemini-weekly": bucket(95) }),
      account(7, { "gemini-5h": bucket(5), "gemini-weekly": bucket(30), "3p-5h": bucket(10), "3p-weekly": bucket(85) }),
    ],
    runningInstances: [{ pid: TREE.agy, mode: "cli", cwd: LEAK_CWD, accountNumber: 7, account: `${LEAK_EMAIL} (Leak Person 1171)`, startedAt: "2026-12-22T11:00:00Z" }],
  });
}

async function quotaFor(model: string, mode: PgrepMode): Promise<GetAgentQuotaOutput> {
  const runner = fakeRunner(mode);
  const quotaService = createQuotaService({
    commands: { agy: [process.execPath, "-e", `process.stdout.write(${JSON.stringify(agySwapStdout())})`] },
    quotaConfig: { ...QUOTA_CONFIG_DEFAULTS }, accountsConfig: {}, logger: createNoopLogger(),
    listLocalProcesses: (options) => {
      const seeds = [options?.rootPid, options?.foregroundPid].filter((pid): pid is number => typeof pid === "number" && pid > 0);
      return listPosixSubtreeProcesses([...new Set(seeds)], { runCommand: runner.runCommand, nowMs: () => 0 });
    },
  });
  const agentId = AgentIdSchema.parse(`${LOCAL_MACHINE_CODE}:t1171`);
  const runtime: AgentQuotaRuntimeView = {
    summary: { provider: "agy", machineCode: LOCAL_MACHINE_CODE },
    terminal: { labels: {}, argv: ["agy", "--model", model, "--mode", "auto"], pid: TREE.root, foreground: null, created_ms: 0 },
  };
  try {
    const res = await resolveAgentQuota({
      quotaService, logger: createNoopLogger(), input: { agentId },
      boardService: { getAgentRuntime: (id) => (id === agentId ? runtime : null) },
    });
    if (!res.ok) throw new Error(`resolveAgentQuota failed: ${res.code}`);
    const text = JSON.stringify(res.output);
    expect(findQuotaLeakViolations(text).map((v) => v.kind), "回包里没有邮箱或本机路径").toEqual([]);
    expect(text, "回包里没有假邮箱、假路径").not.toMatch(/agy-owner-1171|leak-1171|secret-repo|Leak Person/u);
    expect(GetAgentQuotaOutputSchema.safeParse(res.output).error?.issues ?? [], `回包须过契约；调过的命令：\n${runner.calls.join("\n")}`).toEqual([]);
    return res.output;
  } finally {
    quotaService.dispose();
  }
}

const measured = (usedPct: number): Readonly<Record<string, unknown>> => ({ status: "measured", usedPct });

describe("#1171 第 2 条 quota.forAgent 经 ps 父子表认出 agy 进程所属账号", () => {
  it.each<{ mode: PgrepMode; how: string }>([
    { mode: "exit1", how: "pgrep -P 退出码 1" },
    { mode: "exit3", how: "pgrep 报错" },
  ])("#1171 第 2 条 $how：agy 跑 claude-opus-5-5-high → matched、7 号第三方池 5 小时 10% / 7 天 85%", async ({ mode }) => {
    expect(await quotaFor("claude-opus-5-5-high", mode)).toMatchObject({
      provider: "agy", status: "matched", accountId: "7", poolKey: "third_party", fiveHour: measured(10), sevenDay: measured(85), hasHighUsage: true,
    });
  });

  it.each<{ mode: PgrepMode; how: string }>([
    { mode: "exit1", how: "pgrep -P 退出码 1" },
    { mode: "spawn_error", how: "pgrep 起不来" },
  ])("#1171 第 2 条 $how：agy 跑 gemini-4-neon-high → matched、7 号主池 5 小时 5% / 7 天 30%", async ({ mode }) => {
    const output = await quotaFor("gemini-4-neon-high", mode);
    expect(output).toMatchObject({ provider: "agy", status: "matched", accountId: "7", fiveHour: measured(5), sevenDay: measured(30), hasHighUsage: false });
    expect(output.poolKey).not.toBe("third_party");
  });
});
