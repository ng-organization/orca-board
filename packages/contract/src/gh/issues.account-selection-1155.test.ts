// #1155 验收测试（标准 1 契约部分）：工单详情的工作组成员带可选 accountSelection、工作组带可选 recentSelectionFailures。
// - IssueWorkGroupAgentSchema.accountSelection 复用花名册读侧的 AccountSelectionRecordReadSchema（可 null、可省略）：
//   未知原因码原样保留，百分比 / 重置小时 / 消耗分这类字段与数字账号编号一律拒收；
// - IssueWorkGroupSchema.recentSelectionFailures 复用花名册的挑号失败记录（可省略）。
// 新字段尚未进契约时，这里按 unknown 交给 safeParse，静态检查照常通过、运行时必红。
import { expect, it } from "vitest";
import { GetIssueOutputSchema, IssueWorkGroupAgentSchema, IssueWorkGroupSchema } from "../index.ts";

const FUTURE_REASON = "future_custom_reason";
const AT = "2026-12-21T09:30:00.000Z";

function makeSelection(extra: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    strategy: "quota_and_load",
    quotaDataStatus: "ok",
    selectedAlias: "worker-alpha",
    borrowedExpiring: false,
    totalCandidates: 6,
    skippedByReason: { quota_exhausted: 2, five_hour_quota_high: 1, pool_rate_limited: 1, [FUTURE_REASON]: 1 },
    skippedSample: [
      { accountAlias: "worker-beta", reason: "quota_exhausted" },
      { accountAlias: "worker-gamma", reason: "quota_exhausted", allReasons: ["quota_exhausted", "pool_rate_limited"] },
      { accountAlias: "worker-delta", reason: "five_hour_quota_high" },
      { accountAlias: "worker-epsilon", reason: "pool_rate_limited", liveLoad: 3 },
      { accountAlias: "worker-zeta", reason: FUTURE_REASON, allReasons: [FUTURE_REASON] },
    ],
    ...extra,
  };
}

function makeFailure(extra: Readonly<Record<string, unknown>> = {}, withSelection = true): Record<string, unknown> {
  const base = {
    role: "reviewer",
    at: AT,
    code: "NO_ACCOUNT_AVAILABLE",
    message: "No usable account for role \"reviewer\" (2 candidates; skipped: quota_exhausted=1, five_hour_quota_high=1).",
  };
  if (!withSelection) return { ...base, ...extra };
  return {
    ...base,
    accountSelection: makeSelection({
      selectedAlias: null,
      totalCandidates: 2,
      skippedByReason: { quota_exhausted: 1, five_hour_quota_high: 1 },
      skippedSample: [
        { accountAlias: "reviewer-gamma", reason: "quota_exhausted" },
        { accountAlias: "reviewer-delta", reason: "five_hour_quota_high" },
      ],
    }),
    ...extra,
  };
}

function agentWith(accountSelection: unknown): Record<string, unknown> {
  return { id: "m1:t5", status: "working", accountSelection };
}

it("#1155 标准 1 契约：成员 accountSelection 可选可 null，未知原因码原样保留", () => {
  const selection = makeSelection({ borrowedExpiring: true, quotaDataStatus: "unavailable", quotaUnavailableReason: "timeout" });
  const parsed = IssueWorkGroupAgentSchema.safeParse(agentWith(selection));
  expect(parsed.success, JSON.stringify(parsed.error?.issues ?? [])).toBe(true);
  expect(parsed.data).toEqual(agentWith(selection));
  const kept: unknown = parsed.data !== undefined ? Reflect.get(parsed.data, "accountSelection") : undefined;
  expect(JSON.stringify(kept)).toContain(FUTURE_REASON);

  expect(IssueWorkGroupAgentSchema.safeParse(agentWith(null)).success, "accountSelection: null").toBe(true);
  expect(IssueWorkGroupAgentSchema.safeParse({ id: "m1:t5", status: "idle" }).success, "accountSelection 省略").toBe(true);
});

it("#1155 标准 1 契约：accountSelection 里出现百分比 / 重置小时 / 消耗分或数字账号编号时拒收", () => {
  expect(IssueWorkGroupAgentSchema.safeParse(agentWith(makeSelection())).success, "合法记录本身必须先能通过").toBe(true);
  const leaks: readonly (readonly [string, Record<string, unknown>])[] = [
    ["记录上带 usedPct", makeSelection({ usedPct: 92 })],
    ["记录上带 resetsInHours", makeSelection({ resetsInHours: 3 })],
    ["记录上带 burnRateScore", makeSelection({ burnRateScore: 0.7 })],
    ["跳过样本带 usedPct", makeSelection({ skippedSample: [{ accountAlias: "worker-beta", reason: "quota_exhausted", usedPct: 100 }] })],
    ["跳过样本带 resetsInHours", makeSelection({ skippedSample: [{ accountAlias: "worker-beta", reason: "quota_exhausted", resetsInHours: 2 }] })],
    ["选中号是数字编号", makeSelection({ selectedAlias: "3" })],
    ["跳过样本是数字编号", makeSelection({ skippedSample: [{ accountAlias: "7", reason: "quota_exhausted" }] })],
  ];
  for (const [label, selection] of leaks) {
    expect(IssueWorkGroupAgentSchema.safeParse(agentWith(selection)).success, label).toBe(false);
  }
});

it("#1155 标准 1 契约：工作组 recentSelectionFailures 可选，带进工单详情输出后原样保留", () => {
  const failures = [makeFailure(), makeFailure({ role: "worker", at: "2026-12-21T09:40:00.000Z" }, false)];
  const group = { name: "wg-115500-115500", agents: [agentWith(makeSelection())], recentSelectionFailures: failures };
  const parsedGroup = IssueWorkGroupSchema.safeParse(group);
  expect(parsedGroup.success, JSON.stringify(parsedGroup.error?.issues ?? [])).toBe(true);
  expect(parsedGroup.data).toEqual(group);
  expect(IssueWorkGroupSchema.safeParse({ name: "hand-115500", agents: [{ id: "m1:t7", status: "idle" }] }).success).toBe(true);

  const detail = {
    number: 115500, title: "账号池挑号依据展示", url: "https://github.com/acme/widgets/issues/115500", labels: [],
    updatedAt: AT, closedAt: null, pullRequests: [], workGroups: [group], body: "", comments: [],
  };
  const parsedDetail = GetIssueOutputSchema.safeParse(detail);
  expect(parsedDetail.success, JSON.stringify(parsedDetail.error?.issues ?? [])).toBe(true);
  expect(parsedDetail.data).toEqual(detail);

  const leakyFailure = makeFailure({ accountSelection: makeSelection({ usedPct: 100 }) });
  expect(IssueWorkGroupSchema.safeParse({ ...group, recentSelectionFailures: [leakyFailure] }).success, "失败记录里带 usedPct").toBe(false);
});
