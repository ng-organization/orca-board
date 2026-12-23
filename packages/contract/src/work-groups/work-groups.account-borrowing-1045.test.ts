// #1045 验收测试（标准 4 ①：双向同意池外借号）。输入输出约定见 work-groups.account-ranking-1045.test.ts 文件头。
// 借用候选 = 目标设备上已绑定、不在本角色池里、绑定写了 lendable = true 的号；只有角色 allowBorrowExpiring = true、
// limits.burnBeforeResetHours > 0、程序额度可用时才纳入，且 7 天窗口实测、0 < 距重置小时数 <= burnBeforeResetHours、
// 100 - 7 天用量 >= borrowMinRemainingPct、5 小时窗口未达上限；全网负载为 0 时排在池内号前面。
import { describe, expect, it } from "vitest";
import {
  REMOTE_MACHINE_ID,
  agyBinding,
  measured,
  quotaAccount,
  rank,
  type RankScenario,
} from "../testing/account-ranking-test-fixture.ts";

type Json = Record<string, unknown>;

interface BorrowSetup {
  readonly lender?: Json;
  readonly lenderBinding?: Json;
  readonly allowBorrowExpiring?: boolean;
  readonly burnBeforeResetHours?: number;
  readonly lenderLoad?: readonly [number, number];
}

const LENDER_WINDOWS = { fiveHour: measured(10, 2), sevenDay: measured(50, 5) } as const;

function borrowScenario(setup: BorrowSetup): RankScenario {
  return {
    pool: ["agy-a", "agy-b"],
    bindings: [
      agyBinding("agy-a", "1"), agyBinding("agy-b", "2"),
      setup.lenderBinding ?? agyBinding("agy-lend", "8", { lendable: true }),
    ],
    accounts: [
      quotaAccount("1", { sevenDay: measured(20, 100) }),
      quotaAccount("2", { sevenDay: measured(20, 100) }),
      quotaAccount("8", { ...LENDER_WINDOWS, ...setup.lender }),
    ],
    allowBorrowExpiring: setup.allowBorrowExpiring ?? true,
    ...(setup.burnBeforeResetHours !== undefined ? { limits: { burnBeforeResetHours: setup.burnBeforeResetHours } } : {}),
    ...(setup.lenderLoad !== undefined ? { loads: { "agy-lend": setup.lenderLoad } } : {}),
  };
}

function rankedPairs(setup: BorrowSetup): readonly (readonly [string, boolean])[] {
  return rank(borrowScenario(setup)).ranked.map((candidate) => [candidate.accountAlias, candidate.borrowedExpiring] as const);
}

describe("标准 4 ①：双向同意才借池外快清零号", () => {
  it("标准 4 ① 双方同意且借用号全网空闲时，借用号排在池内号前面并标 borrowedExpiring", () => {
    expect(rankedPairs({})).toEqual([["agy-lend", true], ["agy-a", false], ["agy-b", false]]);
  });

  it.each([
    { label: "余量恰好等于下限（剩 10%）", setup: { lender: { sevenDay: measured(90, 5) } } },
    { label: "距重置恰好等于 burnBeforeResetHours", setup: { lender: { sevenDay: measured(50, 24) } } },
  ])("标准 4 ① 边界照借：$label", ({ setup }) => {
    expect(rankedPairs(setup)[0]).toEqual(["agy-lend", true]);
  });

  it.each([
    { label: "单方同意：角色没开 allowBorrowExpiring", setup: { allowBorrowExpiring: false } },
    { label: "单方同意：出借绑定没写 lendable", setup: { lenderBinding: agyBinding("agy-lend", "8") } },
    { label: "burnBeforeResetHours = 0 关闭借号", setup: { burnBeforeResetHours: 0 } },
    { label: "余量不足（7 天剩 8% < 10%）", setup: { lender: { sevenDay: measured(92, 5) } } },
    { label: "距重置超过 burnBeforeResetHours", setup: { lender: { sevenDay: measured(50, 30) } } },
    { label: "7 天窗口未开始倒计时", setup: { lender: { sevenDay: measured(50, null) } } },
    { label: "5 小时窗口已达上限", setup: { lender: { fiveHour: measured(96, 2) } } },
    { label: "出借号额度未知（列表缺号）", setup: { lenderBinding: agyBinding("agy-lend", "6", { lendable: true }) } },
    { label: "出借号只绑在别的设备上", setup: { lenderBinding: agyBinding("agy-lend", "8", { lendable: true, machineId: REMOTE_MACHINE_ID }) } },
  ])("标准 4 ① 不借：$label", ({ setup }) => {
    const aliases = rankedPairs(setup).map(([alias]) => alias);
    expect(aliases).toEqual(["agy-a", "agy-b"]);
  });

  it("标准 4 ① 已有负载的借用号不再插队，与池内号按负载正常打散（仍标 borrowedExpiring）", () => {
    expect(rankedPairs({ lenderLoad: [1, 0] })).toEqual([["agy-a", false], ["agy-b", false], ["agy-lend", true]]);
  });
});
