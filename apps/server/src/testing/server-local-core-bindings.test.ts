import type { AccountBindingEntry } from "@orca-board/contract";
import { OrchestrationConfigError } from "@orca-board/host-runtime";
import { afterEach, describe, expect, it } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { createQuotaService } from "../service/quota-service.ts";
import { runCleanups } from "./work-groups-805-test-fixture.ts";
import { LOCAL_CORE_ID } from "./work-groups-910-core-test-fixture.ts";
import { binding, bootWiring, createWiringHarness, runWiringCleanups } from "./work-groups-910-test-fixture.ts";

afterEach(async () => {
  await runWiringCleanups();
  await runCleanups();
});

describe("startServer localCoreId wiring (m1 == localCoreId)", () => {
  it("connects boardService.getLocalCoreId() to quotaService for localCoreId-keyed account bindings", async () => {
    const h = await createWiringHarness();
    const server = await bootWiring(h, {
      toml: binding(LOCAL_CORE_ID, "agy-local", "agy_swap", "8"),
    });
    expect(server.boardService.getLocalCoreId?.()).toBe(LOCAL_CORE_ID);
    expect(
      server.quotaService.resolveAgentQuotaAccount({
        provider: "agy",
        accountLabel: "agy-local",
        terminalPid: null,
        processTree: [],
      }),
    ).toBe("8");
  });

  it("rejects startup with OrchestrationConfigError when orchestration.toml binds the same alias to both m1 and localCoreId", async () => {
    const h = await createWiringHarness();
    const toml = [
      binding("m1", "agy-dup", "agy_swap", "5"),
      binding(LOCAL_CORE_ID, "agy-dup", "agy_swap", "8"),
    ].join("\n");
    await expect(bootWiring(h, { toml })).rejects.toBeInstanceOf(OrchestrationConfigError);
  });

  it("reads dynamic getLocalCoreId on demand in QuotaService", () => {
    let dynamicCoreId: string | null = null;
    const bindings: readonly AccountBindingEntry[] = [
      { machineId: "core-live-9", accountAlias: "agy-local", adapter: "agy_swap", accountRef: "7" },
    ];
    const svc = createQuotaService({
      commands: {},
      quotaConfig: { cache_ttl_seconds: 180, min_refresh_interval_seconds: 30, timeout_seconds: 10, session_self_reported_stale_seconds: 900 },
      accountsConfig: {},
      accountBindings: bindings,
      getLocalCoreId: () => dynamicCoreId,
      logger: createNoopLogger(),
    });
    expect(svc.resolveAgentQuotaAccount({ provider: "agy", accountLabel: "agy-local", terminalPid: null, processTree: [] })).toBeNull();
    dynamicCoreId = "core-live-9";
    expect(svc.resolveAgentQuotaAccount({ provider: "agy", accountLabel: "agy-local", terminalPid: null, processTree: [] })).toBe("7");
    svc.dispose();
  });
});
