// 挑一个号：保留名额、逐号核对、手动起的进程算负载、对接的号不外借。排序和跳过规则本身在 packages/contract 的单测里测全。
import type { AccountBindingEntry, RoleEntry } from "@orca-board/contract";
import { expect, it } from "vitest";
import {
  AGY, CLAUDE, LIAISON, NOW, account, accountRuntime, bound, liveTerminal, quota,
} from "../testing/work-group-account-test-fixture.ts";
import { selectAccountForRole, type CandidateVerdict, type SelectAccountForRoleInput } from "./work-group-account-select.ts";

const agy = (alias: string, ref: string, extra: Partial<AccountBindingEntry> = {}) => bound(alias, ref, "agy_swap", extra);
const TWO_BINDINGS = [agy("agy-a", "1"), agy("agy-b", "2")];
const TWO_EMPTY = quota({ agy: [account("1", [0, null]), account("2", [0, null])] });
const LENDABLE = { lendable: true } as const;

/** 默认：工人在 agy-a、agy-b 两个空号里挑，排序打平时 agy-a 在前。 */
function pick(overrides: Partial<SelectAccountForRoleInput> = {}) {
  const input: SelectAccountForRoleInput = {
    runtime: accountRuntime(), role: { id: "worker", accountAlias: ["agy-a", "agy-b"] }, aiProgram: AGY, model: "gemini-4-neon-high",
    targetMachineId: "m1", targetMachineKey: "m1", localCoreId: null, bindings: TWO_BINDINGS, aiPrograms: [AGY, CLAUDE], allRoles: [LIAISON],
    snapshot: { capturedAtMs: NOW, terminals: [] }, quotaOutput: TWO_EMPTY, ...overrides,
  };
  return { registry: input.runtime.registry, result: selectAccountForRole(input) };
}

/** 逐号核对照 `verdictOf` 回，记下核对过哪些号。 */
function verifying(verdictOf: (alias: string) => CandidateVerdict) {
  const checked: string[] = [];
  const verifyCandidate = ({ accountAlias }: { readonly accountAlias: string }): Promise<CandidateVerdict> => {
    checked.push(accountAlias);
    return Promise.resolve(verdictOf(accountAlias));
  };
  return { checked, verifyCandidate };
}

/** 换号工具看到 agy 的第 `ref` 号在本机跑着 `count` 个进程。 */
const withRunning = (ref: string, count: number) =>
  ({ ...accountRuntime(), runningAccountCounts: (provider: string) => new Map(provider === "agy" ? [[ref, count]] : []) });

it("一个号没过核对就换下一个，只留挑中那个号的保留名额", async () => {
  const { checked, verifyCandidate } = verifying((alias) => alias === "agy-a" ? { ok: false, scope: "account", reason: "model_not_available" } : { ok: true });
  const { registry, result } = pick({ verifyCandidate });
  expect(await result).toMatchObject({ ok: true, accountAlias: "agy-b", record: { selectedAlias: "agy-b" } });
  expect(checked).toEqual(["agy-a", "agy-b"]);
  expect(registry.size()).toBe(1);
});

it("设备本身不行就整体停下：不再试下一个号，不留保留名额", async () => {
  const { checked, verifyCandidate } = verifying(() => ({ ok: false, scope: "device", reason: "command_not_installed" }));
  const { registry, result } = pick({ verifyCandidate });
  expect(await result).toMatchObject({ ok: false, code: "DEVICE_UNAVAILABLE" });
  expect(checked).toEqual(["agy-a"]);
  expect(registry.size()).toBe(0);
});

it("核对抛异常时先放掉保留名额，再把异常原样抛出", async () => {
  const { registry, result } = pick({ verifyCandidate: () => Promise.reject(new Error("boom")) });
  await expect(result).rejects.toThrow("boom");
  expect(registry.size()).toBe(0);
});

it.each([
  { name: "手动起的进程算负载", runtime: withRunning("1", 2), terminals: [], picked: "agy-b" },
  {
    name: "带账号标签的终端算负载，换号工具也看到它时只算一次", runtime: withRunning("1", 1),
    terminals: [liveTerminal("t1", { "orca.account": "agy-a", "orca.provider": "agy" })], picked: "agy-b",
  },
  {
    // agy-b 有 1 个手动进程；别的程序的同名终端要是把它抵扣掉，两个号打平，就会按名单挑回 agy-b
    name: "别的程序的同名终端不抵扣手动进程", runtime: withRunning("2", 1), pool: ["agy-b", "agy-a"],
    terminals: [liveTerminal("tc1", { "orca.account": "agy-b", "orca.provider": "claude_code" })], picked: "agy-a",
  },
  {
    // cswap 的第 1 号也叫 agy-b；要是把它算进来，agy-b 也多 1 个负载，两个号打平，就会按名单挑回 agy-a
    name: "别的换号工具的同号绑定不算到这个号头上", runtime: withRunning("1", 1), terminals: [],
    bindings: [...TWO_BINDINGS, bound("agy-b", "1", "cswap")], picked: "agy-b",
  },
])("负载大的号排后：$name", async ({ runtime, terminals, pool, bindings, picked }) => {
  const { result } = pick({
    runtime, bindings: bindings ?? TWO_BINDINGS, role: { id: "worker", accountAlias: pool ?? ["agy-a", "agy-b"] },
    snapshot: { capturedAtMs: NOW, terminals },
  });
  expect(await result).toMatchObject({ ok: true, accountAlias: picked });
});

const AGY_LIAISON: RoleEntry = { ...LIAISON, aiProgram: "agy", model: "gemini-4-neon-high" };
const LENDING_QUOTA = quota({ agy: [account("1", [20, 100]), account("2", [10, 2]), account("3", [10, 2], { active: true }), account("4", [20, 4])] });

it.each([
  {
    name: "对接配了短名的号不借，借别的快重置的号", liaison: { ...AGY_LIAISON, accountAlias: "agy-liaison" }, quotaOutput: LENDING_QUOTA,
    bindings: [agy("agy-pool", "1"), agy("agy-liaison", "2", LENDABLE), agy("agy-free", "4", LENDABLE)], terminals: [], picked: "agy-free", borrowed: true,
  },
  {
    name: "对接没配短名时，它那个程序的本机默认登录号不借", liaison: AGY_LIAISON, quotaOutput: LENDING_QUOTA,
    bindings: [agy("agy-pool", "1"), agy("agy-default", "3", LENDABLE)], terminals: [], picked: "agy-pool", borrowed: false,
  },
  {
    name: "在跑的对接终端占着的号不借", liaison: AGY_LIAISON, quotaOutput: LENDING_QUOTA,
    bindings: [agy("agy-pool", "1"), agy("agy-liaison", "2", LENDABLE)],
    terminals: [liveTerminal("t9", { "orca.role": "liaison", "orca.account": "agy-liaison" })], picked: "agy-pool", borrowed: false,
  },
  {
    name: "默认登录号只护同一个程序的：cswap 的第 1 号在登录，agy 的第 1 号照样能借", liaison: LIAISON,
    quotaOutput: quota({ claude_code: [account("1", [10, 2], { active: true })], agy: [account("1", [10, 2])] }),
    bindings: [agy("agy-pool", "9"), bound("claude-default", "1", "cswap", LENDABLE), agy("agy-lend", "1", LENDABLE)],
    terminals: [], picked: "agy-lend", borrowed: true,
  },
])("对接的号不外借：$name", async ({ liaison, quotaOutput, bindings, terminals, picked, borrowed }) => {
  const { result } = pick({
    role: { id: "worker", accountAlias: ["agy-pool"], allowBorrowExpiring: true }, allRoles: [liaison], quotaOutput, bindings,
    snapshot: { capturedAtMs: NOW, terminals },
  });
  expect(await result).toMatchObject({ ok: true, accountAlias: picked, record: { borrowedExpiring: borrowed } });
});
