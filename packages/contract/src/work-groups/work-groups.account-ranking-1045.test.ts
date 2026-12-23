// #1045 验收测试（标准 4：纯函数 rankAccountCandidates 排序与埋错）。测试即约定，小单没写死的地方这样定：
// - 从 @orca-board/contract 导出 rankAccountCandidates(input)，同步、无副作用。input 字段：
//   strategy（"quota_and_load" | "ordered_first_available"）、accountAliases（角色账号池，按配置顺序）、
//   aiProgram（AiProgramEntry，额度来源按 adapter 推）、model（定目标池：agy 跑 gemini-* 看主列，claude-*/gpt-* 看
//   extraPools 里 poolKey = "third_party" 的池）、targetMachineId、localCoreId、bindings（统一账号表，m1 ≡ localCoreId；
//   额度按「主控机上该短名绑定的 accountRef ↔ QuotaAccount.accountId」对号）、quota（QuotaProviderGroup；
//   status = "unavailable" 即整个 AI 程序额度不可用）、nowMs、loads（键是统一账号身份键 `${额度来源}\0${短名}`，
//   值 { effectiveGlobalLoad, effectiveTargetMachineLoad }，缺键按 0）、allowBorrowExpiring、excludeAccountAliases、
//   limits { accountQuotaCapPct, burnBeforeResetHours, borrowMinRemainingPct, quotaMaxStaleSeconds }。
// - 返回 { ranked, skipped, record }：ranked 是可挑候选（含额度未知号与借用号），最该选的在前，每项至少
//   { accountAlias, borrowedExpiring }；skipped 是不可挑的池内号，每项 { accountAlias, reason, allReasons }，
//   reason 是按固定优先级定的主原因，allReasons 含全部命中原因；record 是能过 AccountSelectionRecordSchema 的挑号依据。
// - 额度未知的号不进 skipped，只排在同负载的已知号后面；断言一律看 ranked 的先后，不看内部打分字段。
import { describe, expect, it } from "vitest";
import {
  REMOTE_MACHINE_ID,
  agyBinding,
  isoIn,
  measured,
  quotaAccount,
  rank,
  rankedAliases,
  unavailableQuotaAccount,
  type RankScenario,
} from "../testing/account-ranking-test-fixture.ts";

const POOL3 = ["agy-a", "agy-b", "agy-c"] as const;
const POOL3_BINDINGS = [agyBinding("agy-a", "1"), agyBinding("agy-b", "2"), agyBinding("agy-c", "3")];
const POOL3_ACCOUNTS = [quotaAccount("1"), quotaAccount("2"), quotaAccount("3")];
const KNOWN = { alias: "agy-k", binding: agyBinding("agy-k", "1"), account: quotaAccount("1") } as const;

function withKnown(unknownAlias: string, extra: Partial<RankScenario>): RankScenario {
  return {
    pool: [unknownAlias, KNOWN.alias],
    bindings: [KNOWN.binding, ...(extra.bindings ?? [])],
    accounts: [KNOWN.account, ...(extra.accounts ?? [])],
    ...(extra.targetMachineId !== undefined ? { targetMachineId: extra.targetMachineId } : {}),
  };
}

describe("标准 4 ②：按全网负载优先、目标设备负载次之打散", () => {
  it("标准 4 ② 全网负载低的排前，全网相同再比目标设备负载，与配置顺序相反也照负载排", () => {
    const order = rankedAliases({
      pool: POOL3, bindings: POOL3_BINDINGS, accounts: POOL3_ACCOUNTS,
      loads: { "agy-a": [2, 0], "agy-b": [1, 1], "agy-c": [1, 0] },
    });
    expect(order).toEqual(["agy-c", "agy-b", "agy-a"]);
  });

  it("标准 4 ② 全部空闲时按配置顺序（埋错：排序整体反过来必红）", () => {
    expect(rankedAliases({ pool: POOL3, bindings: POOL3_BINDINGS, accounts: POOL3_ACCOUNTS })).toEqual([...POOL3]);
  });
});

const UNKNOWN_CASES: readonly { readonly label: string; readonly scenario: RankScenario }[] = [
  {
    label: "主控机无该短名映射（remote_unmapped）",
    scenario: withKnown("agy-u", {
      targetMachineId: REMOTE_MACHINE_ID,
      bindings: [agyBinding("agy-u", "7", { machineId: REMOTE_MACHINE_ID }), agyBinding("agy-k", "4", { machineId: REMOTE_MACHINE_ID })],
    }),
  },
  { label: "额度列表缺号（missing_account）", scenario: withKnown("agy-u", { bindings: [agyBinding("agy-u", "9")] }) },
  ...["rate_limited", "timeout", "command_failed", "parse_error", "no_data"].map((reason) => ({
    label: `单号查询失败（${reason}）`,
    scenario: withKnown("agy-u", { bindings: [agyBinding("agy-u", "5")], accounts: [unavailableQuotaAccount("5", reason)] }),
  })),
  {
    label: "双窗均 not_reported（window_not_reported）",
    scenario: withKnown("agy-u", {
      bindings: [agyBinding("agy-u", "5")],
      accounts: [quotaAccount("5", { fiveHour: { status: "not_reported" }, sevenDay: { status: "not_reported" } })],
    }),
  },
  {
    label: "未达上限但数据过旧（stale_data）",
    scenario: withKnown("agy-u", { bindings: [agyBinding("agy-u", "5")], accounts: [quotaAccount("5", { dataUpdatedAt: isoIn(-1) })] }),
  },
];

describe("标准 4 ③：已知与未知同负载时已知优先，已知号有负载时分散到空闲未知号", () => {
  it.each(UNKNOWN_CASES)("标准 4 ③ 额度未知号保留参选、不进 skipped，同负载排在已知号后：$label", ({ scenario }) => {
    const result = rank(scenario);
    expect(result.skipped).toEqual([]);
    expect(result.ranked.map((candidate) => candidate.accountAlias)).toEqual(["agy-k", "agy-u"]);
  });

  it("标准 4 ③ 1 个已知号 + 2 个未知号连选 3 次（每次把选中号负载 +1）依次落到已知、未知 1、未知 2，不都落到已知号", () => {
    const loads: Record<string, readonly [number, number]> = {};
    const picks: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const pick = rank({
        pool: ["agy-k", "agy-u1", "agy-u2"],
        bindings: [KNOWN.binding, agyBinding("agy-u1", "8"), agyBinding("agy-u2", "9")],
        accounts: [KNOWN.account], loads: { ...loads },
      }).ranked[0]?.accountAlias ?? "none";
      picks.push(pick);
      const [globalLoad, targetLoad] = loads[pick] ?? [0, 0];
      loads[pick] = [globalLoad + 1, targetLoad + 1];
    }
    expect(picks).toEqual(["agy-k", "agy-u1", "agy-u2"]);
  });

  it("标准 4 埋错：knownQuotaRank 不得排在负载之前——已知号负载 1、未知号空闲时未知号排第一", () => {
    const order = rankedAliases({
      pool: ["agy-k", "agy-u"], bindings: [KNOWN.binding, agyBinding("agy-u", "9")], accounts: [KNOWN.account],
      loads: { "agy-k": [1, 1] },
    });
    expect(order).toEqual(["agy-u", "agy-k"]);
  });
});

describe("标准 4 ④（#1148 按决定第 115 条改为剩余额度÷离清零小时数比值）：同用量下重置越早越优先，未开始倒计时按 168 小时折算", () => {
  it("标准 4 ④ 同负载同用量时按剩余额度÷离清零小时数降序：重置越早越优先，resetsAt 为空（未开始倒计时）按 168 小时折算排最后", () => {
    const order = rankedAliases({
      pool: ["agy-none", "agy-late", "agy-early"],
      bindings: [agyBinding("agy-none", "1"), agyBinding("agy-late", "2"), agyBinding("agy-early", "3")],
      accounts: [
        quotaAccount("1", { sevenDay: measured(30, null) }),
        quotaAccount("2", { sevenDay: measured(30, 100) }),
        quotaAccount("3", { sevenDay: measured(30, 50) }),
      ],
    });
    expect(order).toEqual(["agy-early", "agy-late", "agy-none"]);
  });

  it("标准 4 ④ 比值相同时再按相关窗口最大用量（含 5 小时窗口）升序", () => {
    const order = rankedAliases({
      pool: ["agy-hot", "agy-cool"],
      bindings: [agyBinding("agy-hot", "1"), agyBinding("agy-cool", "2")],
      accounts: [
        quotaAccount("1", { fiveHour: measured(70, 2), sevenDay: measured(20, 72) }),
        quotaAccount("2", { fiveHour: measured(10, 2), sevenDay: measured(20, 72) }),
      ],
    });
    expect(order).toEqual(["agy-cool", "agy-hot"]);
  });
});

describe("标准 4 ⑥：resetsAt <= nowMs 的实测窗口按已重置 0% 放行", () => {
  it("标准 4 ⑥ 5 小时窗口 100% 但重置时间已过（含恰好等于 nowMs）时照常参选，并按 0% 排在用量 40% 的号前面", () => {
    for (const resetsInHours of [-0.1, 0]) {
      const result = rank({
        pool: ["agy-busy", "agy-reset"],
        bindings: [agyBinding("agy-busy", "1"), agyBinding("agy-reset", "2")],
        accounts: [
          quotaAccount("1", { fiveHour: measured(40, 2), sevenDay: measured(10, 100) }),
          quotaAccount("2", { fiveHour: measured(100, resetsInHours), sevenDay: measured(10, 100) }),
        ],
      });
      expect(result.skipped, `resetsInHours=${String(resetsInHours)}`).toEqual([]);
      expect(result.ranked.map((candidate) => candidate.accountAlias)).toEqual(["agy-reset", "agy-busy"]);
    }
  });

  it("标准 4 ⑥ 7 天窗口 99% 但已过重置时间时不跳过，且按「无倒计时」排在仍在倒计时的号后面", () => {
    const result = rank({
      pool: ["agy-past", "agy-live"],
      bindings: [agyBinding("agy-past", "1"), agyBinding("agy-live", "2")],
      accounts: [quotaAccount("1", { sevenDay: measured(99, -0.5) }), quotaAccount("2", { sevenDay: measured(30, 100) })],
    });
    expect(result.skipped).toEqual([]);
    expect(result.ranked.map((candidate) => candidate.accountAlias)).toEqual(["agy-live", "agy-past"]);
  });
});

describe("标准 4 ⑧：ordered_first_available 按声明顺序挑第一个可用号", () => {
  const scenario: RankScenario = {
    pool: POOL3, bindings: POOL3_BINDINGS,
    accounts: [quotaAccount("1", { fiveHour: measured(99, 2) }), quotaAccount("2", { sevenDay: measured(30, 150) }), quotaAccount("3", { sevenDay: measured(30, 10) })],
    loads: { "agy-b": [3, 3] },
  };

  it("标准 4 ⑧ 首号用满被跳过后挑声明顺序第二个，不看负载与重置时间；quota_and_load 下则挑空闲的第三个", () => {
    expect(rankedAliases({ ...scenario, strategy: "ordered_first_available" })).toEqual(["agy-b", "agy-c"]);
    expect(rankedAliases(scenario)).toEqual(["agy-c", "agy-b"]);
  });

  it("标准 4 ⑧ 声明在前的额度未知号排在已知可用号之后", () => {
    const order = rankedAliases({
      pool: ["agy-u", "agy-k"], bindings: [KNOWN.binding, agyBinding("agy-u", "9")], accounts: [KNOWN.account],
      strategy: "ordered_first_available",
    });
    expect(order).toEqual(["agy-k", "agy-u"]);
  });
});
