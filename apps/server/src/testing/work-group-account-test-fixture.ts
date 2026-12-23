// 工作组测试共用夹具：挑号要用的数据——AI 程序、角色、账号绑定、额度、在跑的终端。时刻一律从 NOW 往后按小时数。
import type {
  AccountBindingEntry, AiProgramEntry, ListQuotaOutput, QuotaAccount, QuotaProvider, RoleEntry,
} from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import type { QuotaService } from "../service/quota-service.ts";
import { createAccountSelectionRuntime, type AccountSelectionRuntime, type CreateAccountSelectionRuntimeOptions } from "../service/work-group-account-runtime.ts";

export const NOW = Date.UTC(2026, 11, 21, 9, 0, 0);

const at = (hours: number): string => new Date(NOW + hours * 3_600_000).toISOString();
const JUST_READ = at(-0.01);

export const AGY: AiProgramEntry = {
  id: "agy", mode: "cli", defaultMachine: "m1", adapter: "builtin:agy", command: ["agy"], modelCheckCommand: ["agy", "models"],
  modelVendorRules: { gemini: "google" }, statusReporting: "osc7501",
};
export const CLAUDE: AiProgramEntry = {
  id: "claude_code", mode: "cli", defaultMachine: "m1", adapter: "builtin:claude_code", command: ["claude"],
  modelVendorRules: { claude: "anthropic" }, statusReporting: "osc7501",
};
/** 对接角色：跑在 claude_code 上、没配账号短名（用的是本机默认登录号）。 */
export const LIAISON: RoleEntry = {
  id: "liaison", layer: 1, displayName: "Liaison", summary: "Talks to the owner.", invocation: "cli", aiProgram: "claude_code",
  model: "claude-opus-5-5", machine: "m1", canSpawnChildren: true, mustDifferVendorFrom: [], escalateQuestionsToParent: false, toolPolicy: "read_only",
};

/** 主控机 m1 上的一条绑定：短名 `alias` 对应换号工具 `adapter` 里的第 `ref` 号。 */
export function bound(
  alias: string, ref: string, adapter: AccountBindingEntry["adapter"], extra: Partial<AccountBindingEntry> = {},
): AccountBindingEntry {
  return { machineId: "m1", accountAlias: alias, adapter, accountRef: ref, ...extra };
}

/** 一个额度窗口：[已用百分比, 几小时后重置（null 是不知道）]。 */
type Usage = readonly [usedPct: number, resetsInHours: number | null];

/** 第 `id` 号的额度；不写五小时窗口就是几乎没用。 */
export function account(id: string, sevenDay: Usage, extra: { readonly fiveHour?: Usage; readonly active?: boolean } = {}): QuotaAccount {
  const measured = ([usedPct, resets]: Usage) => ({ status: "measured" as const, usedPct, resetsAt: resets === null ? null : at(resets) });
  return {
    accountId: id, slotNumber: Number.parseInt(id, 10), shortName: null, active: extra.active === true, disabled: false, planLabel: "Max",
    fiveHour: measured(extra.fiveHour ?? [5, 3]), sevenDay: measured(sevenDay), extraPools: [], status: "ok", unavailableReason: null,
    dataUpdatedAt: JUST_READ, lastKnownAt: JUST_READ, retryAt: null,
  };
}

export function quota(accounts: Partial<Record<QuotaProvider, readonly QuotaAccount[]>>): ListQuotaOutput {
  const group = (provider: QuotaProvider) => {
    const listed = accounts[provider];
    return listed === undefined ? [] : [{ provider, status: "ok" as const, unavailableReason: null, dataUpdatedAt: JUST_READ, accounts: [...listed] }];
  };
  return { providers: [...group("claude_code"), ...group("agy")], fetchedAt: JUST_READ, cacheTtlSeconds: 180, nextManualRefreshAt: null };
}

/** 每次都读到同一份额度的额度服务。 */
export function quotaServiceOf(output: ListQuotaOutput): QuotaService {
  return { listQuota: () => Promise.resolve(output), resolveAgentQuotaAccount: () => null, dispose: () => undefined };
}

/** 时钟停在 NOW、不写日志的挑号运行时。 */
export function accountRuntime(options: Pick<CreateAccountSelectionRuntimeOptions, "herdrClient" | "quotaService"> = {}): AccountSelectionRuntime {
  return createAccountSelectionRuntime({ ...options, logger: { warn: () => undefined, info: () => undefined }, now: () => NOW });
}

export function liveTerminal(address: string, labels: Readonly<Record<string, string>> = {}): HerdrTerminal {
  return {
    address, name: address, parent: null, labels: { ...labels }, argv: [], cwd: "/work", state: "live", created_ms: NOW, title: "", turn: 0,
    reported: true, status: { state: "idle" }, status_ms: NOW,
  };
}
