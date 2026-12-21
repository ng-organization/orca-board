import { type AccountBindingEntry, type AiProgramEntry, type ListQuotaOutput, type RoleEntry } from "@orca-board/contract";
import { expect, it } from "vitest";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { createAccountSelectionRuntime } from "./work-group-account-runtime.ts";
import { selectAccountForRole, type SelectAccountForRoleInput } from "./work-group-account-select.ts";

const NOW = Date.UTC(2026, 11, 21, 9, 0, 0);
const AGY: AiProgramEntry = {
  id: "agy", mode: "cli", defaultMachine: "m1", adapter: "builtin:agy", command: ["agy"],
  modelVendorRules: { gemini: "google" }, statusReporting: "osc7501",
};
const LIAISON: RoleEntry = {
  id: "liaison", layer: 1, displayName: "Liaison", summary: "Talks to the owner.", invocation: "cli", aiProgram: "agy",
  model: "gemini-4-neon-high", accountAlias: "agy-liaison", machine: "m1", canSpawnChildren: true,
  mustDifferVendorFrom: [], escalateQuestionsToParent: false, toolPolicy: "read_only",
};
const iso = (offsetHours: number): string => new Date(NOW + offsetHours * 3_600_000).toISOString();
const bind = (alias: string, ref: string, extra: Partial<AccountBindingEntry> = {}): AccountBindingEntry =>
  ({ machineId: "m1", accountAlias: alias, adapter: "agy_swap", accountRef: ref, ...extra });

function quota(entries: readonly (readonly [string, number, number | null, boolean?])[]): ListQuotaOutput {
  const accounts = entries.map(([id, usedPct, resetsInHours, active]) => ({
    accountId: id, slotNumber: Number.parseInt(id, 10), shortName: null, active: active === true, disabled: false, planLabel: "Max" as const,
    fiveHour: { status: "measured" as const, usedPct: 5, resetsAt: iso(3) },
    sevenDay: { status: "measured" as const, usedPct, resetsAt: resetsInHours === null ? null : iso(resetsInHours) },
    extraPools: [], status: "ok" as const, unavailableReason: null, dataUpdatedAt: iso(-0.01), lastKnownAt: iso(-0.01), retryAt: null,
  }));
  return { providers: [{ provider: "agy", status: "ok", unavailableReason: null, dataUpdatedAt: iso(-0.01), accounts }], fetchedAt: iso(-0.01), cacheTtlSeconds: 180, nextManualRefreshAt: null };
}

function liveTerminal(address: string, labels: Record<string, string>): HerdrTerminal {
  return {
    address, name: address, parent: null, labels, argv: [], cwd: "/work", state: "live", created_ms: NOW, title: "", turn: 0,
    reported: true, status: { state: "idle" }, status_ms: NOW,
  };
}

function input(overrides: Partial<SelectAccountForRoleInput> & Pick<SelectAccountForRoleInput, "bindings" | "quotaOutput">, pool: readonly string[]): SelectAccountForRoleInput {
  const runtime = createAccountSelectionRuntime({ logger: { warn: () => undefined, info: () => undefined }, now: () => NOW });
  return {
    runtime, role: { id: "worker", accountAlias: [...pool] }, aiProgram: AGY, model: "gemini-4-neon-high", targetMachineId: "m1",
    targetMachineKey: "m1", localCoreId: null, aiPrograms: [AGY], allRoles: [LIAISON], snapshot: { capturedAtMs: NOW, terminals: [] },
    ...overrides,
  };
}

it("#1148 逐号核对：账号级失败换下一号并释放保留，设备级失败整体停下", async () => {
  const bindings = [bind("agy-a", "1"), bind("agy-b", "2")];
  const quotaOutput = quota([["1", 0, null], ["2", 0, null]]);
  const verified: string[] = [];
  const base = input({ bindings, quotaOutput, verifyCandidate: ({ accountAlias }) => {
    verified.push(accountAlias);
    return Promise.resolve(accountAlias === "agy-a" ? { ok: false, scope: "account", reason: "model_not_available" } : { ok: true });
  } }, ["agy-a", "agy-b"]);
  const picked = await selectAccountForRole(base);
  expect(picked).toMatchObject({ ok: true, accountAlias: "agy-b", record: { selectedAlias: "agy-b" } });
  expect(verified).toEqual(["agy-a", "agy-b"]);
  expect(base.runtime.registry.size()).toBe(1);

  const deviceDown = input({ bindings, quotaOutput, verifyCandidate: () => Promise.resolve({ ok: false, scope: "device", reason: "command_not_installed" }) }, ["agy-a", "agy-b"]);
  expect(await selectAccountForRole(deviceDown)).toMatchObject({ ok: false, code: "DEVICE_UNAVAILABLE" });
  expect(deviceDown.runtime.registry.size()).toBe(0);
});

it("#1148 本机手动进程与在跑终端合并计入负载，负载大的号排后", async () => {
  const bindings = [bind("agy-a", "1"), bind("agy-b", "2")];
  const quotaOutput = quota([["1", 0, null], ["2", 0, null]]);
  const manual = input({ bindings, quotaOutput }, ["agy-a", "agy-b"]);
  const withManual = { ...manual, runtime: { ...manual.runtime, runningAccountCounts: () => new Map([["1", 2]]) } };
  expect(await selectAccountForRole(withManual)).toMatchObject({ ok: true, accountAlias: "agy-b" });
  const labelled = input({ bindings, quotaOutput, snapshot: { capturedAtMs: NOW, terminals: [liveTerminal("t1", { "orca.account": "agy-a", "orca.provider": "agy" })] } }, ["agy-a", "agy-b"]);
  const countedOnce = { ...labelled, runtime: { ...labelled.runtime, runningAccountCounts: () => new Map([["1", 1]]) } };
  expect(await selectAccountForRole(countedOnce)).toMatchObject({ ok: true, accountAlias: "agy-b" });
});

it("#1148 对接号保护：配置短名、在跑对接终端标签与未配短名时的默认登录号都不被借走", async () => {
  const lend = { lendable: true } as const;
  const quotaOutput = quota([["1", 20, 100], ["2", 10, 2], ["3", 10, 2, true], ["4", 20, 4]]);
  const roleWithBorrow = { id: "worker", accountAlias: ["agy-pool"], allowBorrowExpiring: true };
  const configured = await selectAccountForRole(input({
    bindings: [bind("agy-pool", "1"), bind("agy-liaison", "2", lend), bind("agy-free", "4", lend)], quotaOutput, role: roleWithBorrow,
  }, ["agy-pool"]));
  expect(configured).toMatchObject({ ok: true, accountAlias: "agy-free", record: { borrowedExpiring: true } });

  const unconfiguredLiaison: RoleEntry = { ...LIAISON, accountAlias: undefined };
  const defaultLogin = await selectAccountForRole(input({
    bindings: [bind("agy-pool", "1"), bind("agy-default", "3", lend)], quotaOutput, role: roleWithBorrow, allRoles: [unconfiguredLiaison],
  }, ["agy-pool"]));
  expect(defaultLogin).toMatchObject({ ok: true, accountAlias: "agy-pool", record: { borrowedExpiring: false } });

  const liveLiaison = await selectAccountForRole(input({
    bindings: [bind("agy-pool", "1"), bind("agy-liaison", "2", lend)], quotaOutput, role: roleWithBorrow, allRoles: [unconfiguredLiaison],
    snapshot: { capturedAtMs: NOW, terminals: [liveTerminal("t9", { "orca.role": "liaison", "orca.account": "agy-liaison" })] },
  }, ["agy-pool"]));
  expect(liveLiaison).toMatchObject({ ok: true, accountAlias: "agy-pool", record: { borrowedExpiring: false } });
});
