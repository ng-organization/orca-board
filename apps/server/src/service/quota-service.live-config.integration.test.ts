// 换了编排配置不用重启后台：同一个额度服务实例，中途换账号表。对应工单标准 7。查额度要真跑一条命令，所以是集成测试。
// 接口约定见 ../testing/live-orchestration-config-test-fixture.ts 开头。
import { afterEach, expect, it } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { loadLiveConfig, onLiveConfigCleanup, runLiveConfigCleanups } from "../testing/live-orchestration-config-test-fixture.ts";
import { createQuotaService } from "./quota-service.ts";

afterEach(runLiveConfigCleanups);

const TOOL_OUTPUT = JSON.stringify({ orcaQuotaSchemaVersion: 1, accounts: [{ accountId: "1" }, { accountId: "2" }] });

function bindingsToml(first: string, second: string): string {
  return [[first, "1"], [second, "2"]]
    .map(([alias, ref]) => `[[account_bindings]]\nmachine_id = "m1"\naccount_alias = "${alias ?? ""}"\nadapter = "agy_swap"\naccount_ref = "${ref ?? ""}"`)
    .join("\n");
}

/** 旧表 alpha=1、bravo=2；新表对调成 bravo=1、charlie=2。时钟不走，额度缓存一直有效。 */
async function setup() {
  const live = await loadLiveConfig(bindingsToml("alpha", "bravo"), bindingsToml("bravo", "charlie"));
  const startedAt = new Date("2026-12-22T00:00:00.000Z");
  const service = createQuotaService({
    commands: { agy: [process.execPath, "-e", `process.stdout.write(${JSON.stringify(TOOL_OUTPUT)})`] },
    quotaConfig: { cache_ttl_seconds: 180, min_refresh_interval_seconds: 30, timeout_seconds: 30, session_self_reported_stale_seconds: 900 },
    accountsConfig: {}, accountBindings: live.initial.accountBindings, getOrchestration: () => live.current,
    logger: createNoopLogger(), now: () => startedAt,
  });
  onLiveConfigCleanup(() => { service.dispose(); });
  const numberOf = (accountLabel: string): string | null =>
    service.resolveAgentQuotaAccount({ provider: "agy", accountLabel, terminalPid: null, processTree: [] });
  /** 额度页上 1、2 号显示的短名，以及按短名反查到的号。 */
  const view = async () => {
    const listed = await service.listQuota();
    const agy = listed.providers.find((group) => group.provider === "agy");
    return {
      page: Object.fromEntries((agy?.accounts ?? []).map((account) => [account.accountId, account.shortName])),
      lookup: { alpha: numberOf("alpha"), bravo: numberOf("bravo"), charlie: numberOf("charlie") },
    };
  };
  return { live, service, view };
}

const OLD_VIEW = { page: { 1: "alpha", 2: "bravo" }, lookup: { alpha: "1", bravo: "2", charlie: null } };
const NEW_VIEW = { page: { 1: "bravo", 2: "charlie" }, lookup: { alpha: null, bravo: "1", charlie: "2" } };

it("标准 7：换账号表以后，额度页的短名和按短名认号一起变，不等额度缓存过期", async () => {
  const { live, view } = await setup();
  expect(await view()).toEqual(OLD_VIEW);
  live.current = live.next;
  expect(await view()).toEqual(NEW_VIEW);
});

it("标准 7：正在查额度时换了账号表，查完以后两边也都是新的，旧的对应关系不留在缓存里", async () => {
  const { live, service, view } = await setup();
  const pending = service.listQuota();
  live.current = live.next;
  await pending;
  expect(await view()).toEqual(NEW_VIEW);
});
