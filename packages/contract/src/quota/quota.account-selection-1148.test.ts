// #1148 验收测试（标准 1：挑号比值 burnRateScore 排序、5h 快满线、同一瓶颈窗口、windowScaleRank 隔离、
// 运行时 protectedLiaisonAliases 硬排除、以及花名册读取侧对未知原因码宽容保留）。
//
// 预期导出路径与精确签名（@orca-board/contract -> packages/contract/src/quota/account-selection*.ts、work-group-schemas.ts）：
// - AccountSelectionSkipReasonSchema：新增 "five_hour_quota_high"（紧邻 "quota_exhausted" 之后）
// - AccountSelectionLimits：新增 fiveHourQuotaCapPct: number（默认 90，范围 1..100）
// - RankAccountCandidatesInput：新增可选 protectedLiaisonAliases?: ReadonlySet<string>
// - rankAccountCandidates(input)：排序键升级为
//     (idleBorrowRank, effectiveGlobalLoad, effectiveTargetMachineLoad, knownQuotaRank,
//      windowScaleRank, -burnRateScore, maxRelevantUsedPct, configOrder, accountAlias)
//   其中 burnRateScore = Math.round((remainingPct / effectiveHours) * 1_000_000)，
//   同一瓶颈窗口取 remainingPct 与 resetsAt；7d 实测 windowScaleRank = 0（未开跑/已重置 168h，倒计时下限 1/60h）；
//   仅 5h 实测 windowScaleRank = 1（未开跑/已重置 5h，倒计时下限 1/60h）。
// - WorkGroupMemberRecordSchema：支持可选 accountSelection；花名册读取侧（WorkGroupRosterDocSchema）对
//   accountSelection.skippedByReason / skippedSample 中的未知原因码宽容保留，写盘严格联合 AccountSelectionRecordSchema 仍拒收。
import { expect, it } from "vitest";
import { z } from "zod";
import * as contract from "../index.ts";

type Json = Record<string, unknown>;

const BASE_NOW_MS = Date.parse("2026-12-21T08:00:00.000Z");
const HOUR_MS = 3_600_000;
const AGY_CLI = { id: "agy", mode: "cli", defaultMachine: "m1", adapter: "builtin:agy", modelVendorRules: { claude: "anthropic", gemini: "google", gpt: "openai" }, statusReporting: "osc7501" } as const;
const CLAUDE_CLI = { id: "claude_code", mode: "cli", defaultMachine: "m1", adapter: "builtin:claude_code", modelVendorRules: { claude: "anthropic" }, statusReporting: "osc7501" } as const;
const LIMITS_1148 = { accountQuotaCapPct: 100, fiveHourQuotaCapPct: 90, burnBeforeResetHours: 12, borrowMinRemainingPct: 10, quotaMaxStaleSeconds: 1800 } as const;

const RankOutputSchema = z.object({
  ranked: z.array(z.object({ accountAlias: z.string(), borrowedExpiring: z.boolean(), unknownReason: z.string().optional() })),
  skipped: z.array(z.object({ accountAlias: z.string(), reason: z.string(), allReasons: z.array(z.string()) })),
  record: z.record(z.string(), z.unknown()),
});
type RankOutput = z.infer<typeof RankOutputSchema>;

const atOffsetHours = (hours: number): string => new Date(BASE_NOW_MS + hours * HOUR_MS).toISOString();
const win = (usedPct: number, resetsInHours: number | null): Json => ({ status: "measured", usedPct, resetsAt: resetsInHours === null ? null : atOffsetHours(resetsInHours) });
const bind = (accountAlias: string, accountRef: string, adapter: "agy_swap" | "cswap" = "agy_swap", extra: Json = {}): Json => ({ machineId: "m1", accountAlias, adapter, accountRef, ...extra });

function acct(accountId: string, overrides: Json = {}): Json {
  return {
    accountId, slotNumber: Number.parseInt(accountId, 10), shortName: null, active: false, disabled: false,
    planLabel: "Max", fiveHour: win(10, 3), sevenDay: win(20, 72), extraPools: [],
    status: "ok", unavailableReason: null, dataUpdatedAt: atOffsetHours(-0.02), lastKnownAt: null, retryAt: null,
    ...overrides,
  };
}

interface RankCaseInput {
  readonly pool: readonly string[];
  readonly bindings: readonly Json[];
  readonly accounts: readonly Json[];
  readonly program?: "agy" | "claude_code";
  readonly model?: string;
  readonly allowBorrowExpiring?: boolean;
  readonly protectedLiaisonAliases?: ReadonlySet<string>;
  readonly limits?: Partial<Record<keyof typeof LIMITS_1148, number>>;
}

function invokeRank(input: RankCaseInput): RankOutput {
  const provider = input.program ?? "agy";
  const payload: Json = {
    strategy: "quota_and_load", accountAliases: [...input.pool],
    aiProgram: provider === "claude_code" ? CLAUDE_CLI : AGY_CLI,
    model: input.model ?? (provider === "claude_code" ? "claude-opus-5-5" : "gemini-4-neon-high"),
    targetMachineId: "m1", localCoreId: "local-core-1148", bindings: [...input.bindings],
    quota: { provider, status: "ok", unavailableReason: null, dataUpdatedAt: atOffsetHours(-0.02), accounts: [...input.accounts] },
    nowMs: BASE_NOW_MS, loads: {}, allowBorrowExpiring: input.allowBorrowExpiring ?? false, excludeAccountAliases: [],
    limits: { ...LIMITS_1148, ...input.limits },
    ...(input.protectedLiaisonAliases !== undefined ? { protectedLiaisonAliases: input.protectedLiaisonAliases } : {}),
  };
  const fn: unknown = Reflect.get(contract, "rankAccountCandidates");
  if (typeof fn !== "function") throw new Error("contract 缺少 rankAccountCandidates");
  return RankOutputSchema.parse(Reflect.apply(fn, undefined, [payload]));
}

it("#1148 标准 1：burnRateScore 三组边界——未开跑满额(100/168) 排在已开跑长周期残血(50/100h)之前、已开跑快清零(50/20h)之后（反序埋错必红）", () => {
  const out = invokeRank({
    pool: ["acct-long-low", "acct-unstarted", "acct-fast-reset"],
    bindings: [bind("acct-long-low", "1"), bind("acct-unstarted", "2"), bind("acct-fast-reset", "3")],
    accounts: [acct("1", { sevenDay: win(50, 100) }), acct("2", { sevenDay: win(0, null) }), acct("3", { sevenDay: win(50, 20) })],
  });
  expect(out.skipped).toEqual([]);
  expect(out.ranked.map((item) => item.accountAlias)).toEqual(["acct-fast-reset", "acct-unstarted", "acct-long-low"]);
});

it("#1148 标准 1：已重置 7d 窗口按 100/168 计算比值，极短剩余时间夹紧到 1/60h 不除零且保持确定性顺序", () => {
  const out = invokeRank({
    pool: ["acct-long-low", "acct-reset-past", "acct-clamped-low", "acct-clamped-high"],
    bindings: [bind("acct-long-low", "1"), bind("acct-reset-past", "2"), bind("acct-clamped-low", "3"), bind("acct-clamped-high", "4")],
    accounts: [
      acct("1", { sevenDay: win(50, 100) }),
      acct("2", { sevenDay: win(95, -0.2) }),
      acct("3", { sevenDay: win(90, 1 / 360) }),
      acct("4", { sevenDay: win(50, 1 / 360) }),
    ],
  });
  expect(out.skipped).toEqual([]);
  expect(out.ranked.map((item) => item.accountAlias)).toEqual(["acct-clamped-high", "acct-clamped-low", "acct-reset-past", "acct-long-low"]);
});

it("#1148 标准 1：Claude scoped 池与主列并存时按有效已用最高的同一瓶颈窗口取剩余量与 resetsAt", () => {
  const out = invokeRank({
    program: "claude_code",
    model: "claude-opus-5-5",
    pool: ["claude-scoped-slow", "claude-unstarted", "claude-primary-mid", "claude-scoped-fast"],
    bindings: [bind("claude-scoped-slow", "1", "cswap"), bind("claude-unstarted", "2", "cswap"), bind("claude-primary-mid", "3", "cswap"), bind("claude-scoped-fast", "4", "cswap")],
    accounts: [
      acct("1", { sevenDay: win(20, 10), extraPools: [{ poolKey: "opus", label: "Opus", fiveHour: win(10, 2), sevenDay: win(80, 100) }] }),
      acct("2", { sevenDay: win(0, null) }),
      acct("3", { sevenDay: win(50, 50) }),
      acct("4", { sevenDay: win(20, 100), extraPools: [{ poolKey: "opus", label: "Opus", fiveHour: win(10, 2), sevenDay: win(60, 10) }] }),
    ],
  });
  expect(out.skipped).toEqual([]);
  expect(out.ranked.map((item) => item.accountAlias)).toEqual(["claude-scoped-fast", "claude-primary-mid", "claude-unstarted", "claude-scoped-slow"]);
});

it("#1148 标准 1：7d 池(windowScaleRank=0) 与纯 5h 池(windowScaleRank=1) 隔离，纯 5h 池内按 5h 比值降序", () => {
  const out = invokeRank({
    pool: ["agy-5h-slow", "agy-5h-unstarted", "agy-5h-fast", "agy-7d"],
    bindings: [bind("agy-5h-slow", "1"), bind("agy-5h-unstarted", "2"), bind("agy-5h-fast", "3"), bind("agy-7d", "4")],
    accounts: [
      acct("1", { fiveHour: win(80, 4), sevenDay: { status: "not_reported" } }),
      acct("2", { fiveHour: win(0, null), sevenDay: { status: "not_reported" } }),
      acct("3", { fiveHour: win(10, 2), sevenDay: { status: "not_reported" } }),
      acct("4", { fiveHour: win(10, 2), sevenDay: win(20, 100) }),
    ],
  });
  expect(out.skipped).toEqual([]);
  expect(out.ranked.map((item) => item.accountAlias)).toEqual(["agy-7d", "agy-5h-fast", "agy-5h-unstarted", "agy-5h-slow"]);
});

it("#1148 标准 1：5h 达 fiveHourQuotaCapPct(90) 跳过记 five_hour_quota_high，89% 放行，过旧未重置仍跳过", () => {
  const out = invokeRank({
    pool: ["agy-5h-exact", "agy-5h-stale", "agy-5h-ok", "agy-5h-reset"],
    bindings: [bind("agy-5h-exact", "1"), bind("agy-5h-stale", "2"), bind("agy-5h-ok", "3"), bind("agy-5h-reset", "4")],
    accounts: [
      acct("1", { fiveHour: win(90, 2), sevenDay: win(10, 80) }),
      acct("2", { fiveHour: win(92, 2), sevenDay: win(10, 80), dataUpdatedAt: atOffsetHours(-3) }),
      acct("3", { fiveHour: win(89, 2), sevenDay: win(10, 80) }),
      acct("4", { fiveHour: win(95, -0.1), sevenDay: win(10, 80) }),
    ],
  });
  expect(out.ranked.map((item) => item.accountAlias)).toEqual(["agy-5h-reset", "agy-5h-ok"]);
  expect(out.skipped).toEqual([
    expect.objectContaining({ accountAlias: "agy-5h-exact", reason: "five_hour_quota_high" }),
    expect.objectContaining({ accountAlias: "agy-5h-stale", reason: "five_hour_quota_high" }),
  ]);
});

it("#1148 标准 1：优先级 quota_exhausted > five_hour_quota_high > pool_rate_limited，且 5h 快满不可借用", () => {
  const out = invokeRank({
    pool: ["agy-both-exhausted", "agy-high-and-limited", "agy-ok"],
    bindings: [bind("agy-both-exhausted", "1"), bind("agy-high-and-limited", "2"), bind("agy-ok", "3"), bind("agy-lend-5h-high", "4", "agy_swap", { lendable: true })],
    accounts: [
      acct("1", { fiveHour: win(92, 2), sevenDay: win(100, 30) }),
      acct("2", { fiveHour: win(91, 2), sevenDay: win(10, 30), rateLimited: true, rateLimitedUntil: atOffsetHours(1) }),
      acct("3", { fiveHour: win(10, 2), sevenDay: win(20, 80) }),
      acct("4", { fiveHour: win(95, 2), sevenDay: win(20, 4) }),
    ],
    allowBorrowExpiring: true,
  });
  expect(out.ranked.map((item) => item.accountAlias)).toEqual(["agy-ok"]);
  expect(out.skipped.map((s) => ({ alias: s.accountAlias, reason: s.reason }))).toEqual([
    { alias: "agy-both-exhausted", reason: "quota_exhausted" },
    { alias: "agy-high-and-limited", reason: "five_hour_quota_high" },
  ]);
  expect(out.skipped[0]?.allReasons).toEqual(expect.arrayContaining(["quota_exhausted", "five_hour_quota_high"]));
  expect(out.skipped[1]?.allReasons).toEqual(expect.arrayContaining(["five_hour_quota_high", "pool_rate_limited"]));
});

it("#1148 标准 1：protectedLiaisonAliases 中的号即便 lendable=true 且快清零也绝不被池外借用", () => {
  const out = invokeRank({
    pool: ["agy-pool"],
    bindings: [bind("agy-pool", "1"), bind("agy-liaison", "2", "agy_swap", { lendable: true }), bind("agy-lend-ok", "3", "agy_swap", { lendable: true })],
    accounts: [acct("1", { sevenDay: win(20, 100) }), acct("2", { sevenDay: win(10, 2) }), acct("3", { sevenDay: win(20, 4) })],
    allowBorrowExpiring: true,
    protectedLiaisonAliases: new Set(["agy-liaison"]),
  });
  expect(out.ranked.map((item) => item.accountAlias)).toEqual(["agy-lend-ok", "agy-pool"]);
  expect(out.ranked[0]?.borrowedExpiring).toBe(true);
  expect(out.ranked.some((item) => item.accountAlias === "agy-liaison")).toBe(false);
});

it("#1148 标准 1：写盘严格联合拒收未知原因码，花名册读取侧对未知原因码宽容保留", () => {
  const futureRecord: Json = {
    strategy: "quota_and_load", quotaDataStatus: "ok", selectedAlias: "agy-ok", borrowedExpiring: false, totalCandidates: 2,
    skippedByReason: { future_skip_reason_v2: 1 },
    skippedSample: [{ accountAlias: "agy-future", reason: "future_skip_reason_v2", allReasons: ["future_skip_reason_v2", "five_hour_quota_high"] }],
  };
  expect(contract.AccountSelectionRecordSchema.safeParse(futureRecord).success).toBe(false);
  const rosterParsed = contract.WorkGroupRosterDocSchema.safeParse({
    groupId: "wg-1148-read01", projectId: "repo:0123456789abcdef", issueNumber: 1148, leadTerminalId: "m1:t1",
    configVersion: "a".repeat(64), createdAt: "2026-12-21T08:00:00.000Z",
    members: [{ terminalId: "m1:t2", address: "t2", role: "worker", deliveredReportSeq: 0, accountSelection: futureRecord }],
  });
  expect(rosterParsed.success).toBe(true);
  const savedMember = rosterParsed.success ? rosterParsed.data.members[0] : undefined;
  const savedSelection: unknown = savedMember !== undefined ? Reflect.get(savedMember, "accountSelection") : undefined;
  expect(savedSelection).toMatchObject({
    selectedAlias: "agy-ok",
    skippedByReason: { future_skip_reason_v2: 1 },
    skippedSample: [expect.objectContaining({ reason: "future_skip_reason_v2" })],
  });
});
