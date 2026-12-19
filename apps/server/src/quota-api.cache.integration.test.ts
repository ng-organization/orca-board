// 验收测试：#770（#738 额度页 4/5）第 2 条。只看外面看得到的：真起后台（可控时钟，默认 180 秒缓存、30 秒冷却），
// 经 HTTP 调 GET /quota；命令执行了几次看假命令自己记的次数。时间一律拨钟，不真等。
// 夹具见 quota-api-test-fixture.ts、quota-tool-output-test-fixture.ts。
import { afterEach, describe, expect, it } from "vitest";
import { accountIds, accountOf, groupOf, instantOf, rec } from "./quota-api-read-test-fixture.ts";
import {
  cleanupQuotaApi,
  listQuota,
  startQuotaServer,
  writeClaudeAndAgyCommands,
  writeFakeQuotaCommand,
  type QuotaServer,
} from "./quota-api-test-fixture.ts";
import { ACCOUNTS_TOML, OFFSETS, agyFleetStdout, cswapFleetStdout, msAt } from "./quota-tool-output-test-fixture.ts";

afterEach(cleanupQuotaApi);

const CLAUDE_IDS = ["1", "2", "3", "4", "5"];

interface CachedSetup extends QuotaServer {
  /** [claude_code 命令执行次数, agy 命令执行次数] */
  readonly calls: () => readonly number[];
}

async function startCached(delayMs = 0): Promise<CachedSetup> {
  const commands =
    delayMs === 0
      ? writeClaudeAndAgyCommands()
      : {
          claude_code: writeFakeQuotaCommand("claude-quota-fake", { stdout: cswapFleetStdout(), delayMs }),
          agy: writeFakeQuotaCommand("agy-quota-fake", { stdout: agyFleetStdout(), delayMs }),
        };
  const started = await startQuotaServer({ commands, extraToml: ACCOUNTS_TOML });
  return { ...started, calls: () => [commands.claude_code.calls(), commands.agy.calls()] };
}

/** 时间差在 1 秒内（工具和契约的时间都可能只到秒）。 */
function expectNear(actualMs: number | null, expectedMs: number, what: string): void {
  expect(actualMs, what).not.toBeNull();
  expect(Math.abs((actualMs ?? Number.NaN) - expectedMs), `${what}: ${new Date(actualMs ?? 0).toISOString()}`).toBeLessThanOrEqual(1_000);
}

describe("#770 第 2 条 缓存与去重", () => {
  it("#770 第 2 条 180 秒内多次 GET /quota 只执行一次命令（拨钟到第 0、60、179 秒各调一次）", async () => {
    const { server, clock, calls } = await startCached();
    await listQuota(server);
    clock.advanceSeconds(60);
    await listQuota(server);
    clock.advanceSeconds(119);
    const last = await listQuota(server);
    expect(calls()).toEqual([1, 1]);
    expect(accountIds(groupOf(last, "claude_code"))).toEqual(CLAUDE_IDS);
  });

  it("#770 第 2 条 同时来 5 个请求共享同一次子进程（命令故意慢 400 毫秒）", async () => {
    const { server, calls } = await startCached(400);
    const bodies = await Promise.all(Array.from({ length: 5 }, () => listQuota(server)));
    expect(calls()).toEqual([1, 1]);
    expect(bodies.map((body) => accountIds(groupOf(body, "claude_code")))).toEqual(Array.from({ length: 5 }, () => CLAUDE_IDS));
  });
});

describe("#770 第 2 条 手动刷新冷却", () => {
  it("#770 第 2 条 30 秒冷却内 refresh=true 不重复执行、照回缓存并给 nextManualRefreshAt；过了冷却再 refresh=true 才执行", async () => {
    const { server, clock, calls } = await startCached();
    await listQuota(server);
    const firstRunMs = clock.nowMs();

    clock.advanceSeconds(10);
    const cooled = await listQuota(server, { refresh: true });
    expect(calls()).toEqual([1, 1]);
    expectNear(instantOf(rec(cooled)["nextManualRefreshAt"]), firstRunMs + 30_000, "nextManualRefreshAt");
    expect(accountIds(groupOf(cooled, "claude_code"))).toEqual(CLAUDE_IDS);

    clock.advanceSeconds(21);
    await listQuota(server, { refresh: true });
    expect(calls()).toEqual([2, 2]);
  });
});

describe("#770 第 2 条 数据真实年龄", () => {
  it("#770 第 2 条 dataUpdatedAt 取工具上报的数据时间（usageFetchedAt 或 now - usageAgeSeconds）与本次执行完成时间里较旧的", async () => {
    const { server, clock } = await startCached();
    const body = await listQuota(server);
    const ranAt = clock.nowMs();
    const claude = groupOf(body, "claude_code");
    expectNear(instantOf(accountOf(claude, "1")["dataUpdatedAt"]), msAt(OFFSETS.proFetched), "cswap 1 号（10 分钟前抓的）");
    expectNear(instantOf(accountOf(claude, "3")["dataUpdatedAt"]), msAt(OFFSETS.headerFetched), "cswap 3 号（1 分钟前抓的）");
    expectNear(instantOf(accountOf(claude, "2")["dataUpdatedAt"]), ranAt, "cswap 2 号（工具报的比执行时间还新）");
    const agyNormal = accountOf(groupOf(body, "agy"), "1");
    expectNear(instantOf(agyNormal["dataUpdatedAt"]), ranAt - OFFSETS.agyAgeSeconds * 1_000, "agy 1 号（只报 usageAgeSeconds）");
    const groupUpdated = instantOf(claude["dataUpdatedAt"]);
    expect(groupUpdated).not.toBeNull();
    expect(groupUpdated ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(ranAt + 1_000);
  });
});
