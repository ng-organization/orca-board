// 验收测试：#770（#738 额度页 4/5）第 1 条。只看外面看得到的：真起后台，配置里的 quota_command 指向假命令
// （吐造好的 cswap / agy-swap / 公开标准格式 JSON），经 HTTP 调 GET /quota 看解析结果；隐私串查响应全文和
// 后台收到的全部日志。夹具见 quota-api-test-fixture.ts、quota-tool-output-test-fixture.ts。
import { QUOTA_THIRD_PARTY_POOL_KEY, containsEmailLikeText, type QuotaProvider } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import {
  accountIdOf,
  accountOf,
  groupOf,
  instantOf,
  leakHits,
  listAt,
  measuredPcts,
  poolsOf,
  rec,
  windowOf,
} from "./quota-api-read-test-fixture.ts";
import {
  cleanupQuotaApi,
  listQuota,
  resolveViaQuotaService,
  startQuotaServer,
  writeFakeQuotaCommand,
  writeFleetCommands,
  type QuotaServer,
  type ResolveAccountInput,
} from "./quota-api-test-fixture.ts";
import {
  ACCOUNTS_TOML,
  AGY_INSTANCES,
  BAD_JSON_STDOUT,
  OFFSETS,
  PRIVATE_TOKENS,
  RAW_INPUT_TOKENS,
  SCHEMA_INVALID_CSWAP_STDOUT,
  msAt,
} from "./quota-tool-output-test-fixture.ts";

afterEach(cleanupQuotaApi);

async function startFleet(): Promise<QuotaServer & { readonly body: unknown }> {
  const started = await startQuotaServer({ commands: writeFleetCommands(), extraToml: ACCOUNTS_TOML });
  return { ...started, body: await listQuota(started.server) };
}

function shortNames(body: unknown, provider: QuotaProvider): Record<string, unknown> {
  const accounts = listAt(groupOf(body, provider), "accounts").map(rec);
  return Object.fromEntries(accounts.map((account) => [String(account["accountId"]), account["shortName"]]));
}

describe("#770 第 1 条 cswap 格式", () => {
  it("#770 第 1 条 cswap：正常 Pro 照读实测；非 header 来源无 fiveHour 的 Ultra → 5 小时「不限」；header 来源缺 fiveHour → not_reported；scoped 进 extraPools", async () => {
    const group = groupOf((await startFleet()).body, "claude_code");
    const pro = accountOf(group, "1");
    expect(pro).toMatchObject({ planLabel: "Pro", status: "ok", unavailableReason: null, active: true });
    expect(windowOf(pro, "fiveHour")).toMatchObject({ status: "measured", usedPct: 35 });
    expect(instantOf(windowOf(pro, "fiveHour")["resetsAt"])).toBe(msAt(OFFSETS.proFiveHourReset));
    expect(windowOf(pro, "sevenDay")).toMatchObject({ status: "measured", usedPct: 60 });

    const ultra = accountOf(group, "2");
    expect(ultra).toMatchObject({ planLabel: "Ultra", status: "ok", active: false });
    expect(windowOf(ultra, "fiveHour")).toEqual({ status: "unlimited" });
    expect(windowOf(ultra, "sevenDay")).toMatchObject({ status: "measured", usedPct: 20 });
    const scoped = poolsOf(ultra).filter((pool) => JSON.stringify(pool).toLowerCase().includes("fable"));
    expect(scoped.map((pool) => windowOf(pool, "sevenDay"))).toEqual([expect.objectContaining({ status: "measured", usedPct: 55 })]);

    const header = accountOf(group, "3");
    expect(windowOf(header, "fiveHour")).toEqual({ status: "not_reported" });
    expect(windowOf(header, "sevenDay")).toMatchObject({ status: "measured", usedPct: 70 });
  });

  it("#770 第 1 条 cswap：http-429 限流带过期 lastGoodUsage → 主状态查不到（rate_limited），附 lastKnownAt / retryAt，不拿旧值当现值；Free 号 → free_plan", async () => {
    const group = groupOf((await startFleet()).body, "claude_code");
    const limited = accountOf(group, "4");
    expect(limited).toMatchObject({ status: "unavailable", unavailableReason: "rate_limited" });
    expect(instantOf(limited["lastKnownAt"])).toBe(msAt(OFFSETS.rateLimitedLastGood));
    expect(instantOf(limited["retryAt"])).toBe(msAt(OFFSETS.rateLimitedRetry));
    expect(measuredPcts(limited)).toEqual([]);
    expect(JSON.stringify(limited)).not.toMatch(/97\.3|88\.6/u);

    const free = accountOf(group, "5");
    expect(free).toMatchObject({ status: "unavailable", unavailableReason: "free_plan", planLabel: "Free" });
    expect(measuredPcts(free)).toEqual([]);
  });
});

describe("#770 第 1 条 agy-swap 格式", () => {
  it("#770 第 1 条 agy-swap：正常号照读；缺 gemini-5h 的周满号 5 小时标 not_reported（绝不标不限）；带 3p-* 的全模型号 extraPools 里有 third_party", async () => {
    const group = groupOf((await startFleet()).body, "agy");
    const normal = accountOf(group, "1");
    expect(windowOf(normal, "fiveHour")).toMatchObject({ status: "measured", usedPct: 12.5 });
    expect(windowOf(normal, "sevenDay")).toMatchObject({ status: "measured", usedPct: 40 });
    expect(poolsOf(normal).map((pool) => pool["poolKey"])).not.toContain(QUOTA_THIRD_PARTY_POOL_KEY);

    const weeklyFull = accountOf(group, "2");
    expect(windowOf(weeklyFull, "fiveHour")).toEqual({ status: "not_reported" });
    expect(windowOf(weeklyFull, "sevenDay")).toMatchObject({ status: "measured", usedPct: 100 });

    const allModels = accountOf(group, "3");
    expect(windowOf(allModels, "fiveHour")).toMatchObject({ status: "measured", usedPct: 5 });
    expect(windowOf(allModels, "sevenDay")).toMatchObject({ status: "measured", usedPct: 30 });
    const thirdParty = poolsOf(allModels).filter((pool) => pool["poolKey"] === QUOTA_THIRD_PARTY_POOL_KEY);
    expect(thirdParty).toHaveLength(1);
    expect(windowOf(rec(thirdParty[0]), "fiveHour")).toEqual({ status: "measured", usedPct: 0, resetsAt: null });
    expect(windowOf(rec(thirdParty[0]), "sevenDay")).toMatchObject({ status: "measured", usedPct: 100 });
  });

  it("#770 第 1 条 agy-swap：runningInstances 的 pid → 编号接进三级认号第 ② 级（pid 落在终端进程树里才认）", async () => {
    const { server } = await startFleet();
    const tree = [
      { pid: 4_240_000, ppid: 1, startTimeTicks: null },
      { pid: 4_240_001, ppid: 4_240_000, startTimeTicks: null },
      { pid: AGY_INSTANCES.inTree.pid, ppid: 4_240_001, startTimeTicks: null },
      { pid: 4_250_000, ppid: 1, startTimeTicks: null },
      { pid: AGY_INSTANCES.elsewhere.pid, ppid: 4_250_000, startTimeTicks: null },
    ];
    const base: ResolveAccountInput = { provider: "agy", accountLabel: null, terminalPid: 4_240_000, processTree: tree };
    expect(accountIdOf(await resolveViaQuotaService(server, base))).toBe(String(AGY_INSTANCES.inTree.accountNumber));
    expect(accountIdOf(await resolveViaQuotaService(server, { ...base, terminalPid: 4_260_000 }))).toBeNull();
  });
});

describe("#770 第 1 条 公开标准格式", () => {
  it("#770 第 1 条 公开标准格式（orcaQuotaSchemaVersion: 1）：窗口按明写的 status 照读，缺的字段一律 not_reported", async () => {
    const group = groupOf((await startFleet()).body, "codex");
    expect(windowOf(accountOf(group, "1"), "fiveHour")).toMatchObject({ status: "measured", usedPct: 42.5 });
    expect(windowOf(accountOf(group, "1"), "sevenDay")).toEqual({ status: "unlimited" });
    expect(windowOf(accountOf(group, "2"), "fiveHour")).toEqual({ status: "unavailable", reason: "login_expired" });
    expect(windowOf(accountOf(group, "2"), "sevenDay")).toEqual({ status: "not_reported" });
    expect(windowOf(accountOf(group, "3"), "fiveHour")).toEqual({ status: "not_reported" });
    expect(windowOf(accountOf(group, "3"), "sevenDay")).toEqual({ status: "measured", usedPct: 10, resetsAt: null });
  });
});

describe("#770 第 1 条 短名与防泄露", () => {
  it("#770 第 1 条 短名只从配置 [accounts.m1.<provider>] 反查：不用工具的 alias / shortName，不串别的机器、别的程序的表", async () => {
    const { body } = await startFleet();
    expect(shortNames(body, "claude_code")).toEqual({ "1": "claude-main", "2": "claude-ultra", "3": null, "4": null, "5": null });
    expect(shortNames(body, "agy")).toEqual({ "1": "agy-lead", "2": "agy-worker", "3": "agy-third-party" });
    expect(shortNames(body, "codex")).toEqual({ "1": "codex-solo", "2": null, "3": null });
  });

  it("#770 第 1 条 响应与诊断日志里没有夹具塞的邮箱、人名 alias、组织名、cwd、runningInstances[].account、stderr", async () => {
    const { body, logger } = await startFleet();
    const bodyText = JSON.stringify(body);
    expect(leakHits([bodyText], PRIVATE_TOKENS)).toEqual([]);
    expect(leakHits(logger.lines, PRIVATE_TOKENS)).toEqual([]);
    expect(containsEmailLikeText(bodyText)).toBe(false);
    expect(logger.lines.filter((line) => containsEmailLikeText(line))).toEqual([]);
  });

  it("#770 第 1 条 Zod 校验不过、JSON 不合法、非零退出时，响应与日志里没有原始输入值和 stderr", async () => {
    const commands = {
      claude_code: writeFakeQuotaCommand("claude-quota-fake", { stdout: SCHEMA_INVALID_CSWAP_STDOUT }),
      agy: writeFakeQuotaCommand("agy-quota-fake", { stdout: BAD_JSON_STDOUT }),
      codex: writeFakeQuotaCommand("codex-quota-fake", { stdout: "", exitCode: 2 }),
    };
    const { server, logger } = await startQuotaServer({ commands, extraToml: ACCOUNTS_TOML });
    const body = await listQuota(server);
    expect([commands.claude_code.calls(), commands.agy.calls(), commands.codex.calls()]).toEqual([1, 1, 1]);
    expect(groupOf(body, "agy")).toMatchObject({ status: "unavailable" });
    expect(groupOf(body, "codex")).toMatchObject({ status: "unavailable" });
    const texts = [JSON.stringify(body), ...logger.lines];
    expect(leakHits(texts, [...PRIVATE_TOKENS, ...RAW_INPUT_TOKENS])).toEqual([]);
    expect(texts.filter((text) => containsEmailLikeText(text))).toEqual([]);
  });
});
