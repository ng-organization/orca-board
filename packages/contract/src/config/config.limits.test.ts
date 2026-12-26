import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as contract from "../index.ts";

// #1028 验收测试（编排表 limits 与 mainAhead 监视配置 · 契约部分）。测试即约定，小单没写死的地方这样定：
// - OrchestrationLimitsSchema、MainAheadWatchEntrySchema、MainAheadWatchTableSchema 从 @orca-board/contract
//   公开入口导出；预写时还不存在，所以一律按名字现取。
// - OrchestrationTablesSchema 解析结果里的 limits / mainAhead 字段同样按名字读，免得功能落地前类型检查报错。
// - 条目字段用 camelCase：id、repoDir、deployedDir、remote、branch、ignorePatterns。

const DEFAULT_LIMITS = {
  stallMinutes: 20,
  backgroundWaitMinutes: 60,
  liaisonWaitMinutes: 20,
  parentWaitMinutes: 5,
  quotaRelaunchGapMinutes: 10,
  newGroupGraceSeconds: 180,
  supervisorIntervalSeconds: 30,
  gcSweepGapSeconds: 300,
  accountQuotaCapPct: 100,
  fiveHourQuotaCapPct: 90,
  burnBeforeResetHours: 12,
  borrowMinRemainingPct: 10,
  quotaMaxStaleSeconds: 1800,
  claimMaxFiles: 60,
  machineMaxLoadPerCore: 1.5,
  machineMinAvailableMemPct: 15,
  answerUndoSeconds: 10,
} as const;
const DEMO_WATCH = { id: "demo", repoDir: "/srv/repos/demo", deployedDir: "/srv/deploy/demo" } as const;

// 只含既有字段的最小三张表：不带 limits / mainAhead / accountBindings，模拟功能落地前的调用方。
const LEGACY_TABLES = {
  roles: [{
    id: "liaison", layer: 1, displayName: "Liaison", summary: "Talks with the owner.",
    invocation: "cli", aiProgram: "claude_code", model: "claude-opus-5-5", toolPolicy: "read_only",
  }],
  aiPrograms: [{ id: "claude_code", mode: "cli", adapter: "builtin:claude_code", modelVendorRules: { claude: "anthropic" } }],
  workflow: [{ id: "open_issue", order: 1, ownerRole: "liaison" }],
  reportKinds: ["done", "decide", "stuck"],
};

function schemaExport(name: string): z.ZodType {
  const value: unknown = Reflect.get(contract, name);
  if (!(value instanceof z.ZodType)) throw new Error(`@orca-board/contract 没有导出 zod schema ${name}`);
  return value;
}

function fieldOf(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

function parsedData(schema: z.ZodType, input: unknown): unknown {
  const result = schema.safeParse(input);
  if (!result.success) throw new Error(`预期解析通过，实际失败：${JSON.stringify(result.error.issues)}`);
  return result.data;
}

describe("#1028 标准4：向后兼容", () => {
  it("#1028 标准4：不传 limits / mainAhead 时 OrchestrationTablesSchema.safeParse 照常通过并填充默认值", () => {
    const result = contract.OrchestrationTablesSchema.safeParse(LEGACY_TABLES);
    expect(result.success, JSON.stringify(result.error?.issues)).toBe(true);
    expect(fieldOf(result.data, "limits")).toEqual(DEFAULT_LIMITS);
    expect(fieldOf(result.data, "mainAhead")).toEqual([]);
    expect(result.data?.accountBindings).toEqual([]);
    expect(result.data?.roles.map((role) => role.id)).toEqual(["liaison"]);
  });
});

describe("#1028 标准1：limits 默认值与局部覆写（契约层）", () => {
  it("#1028 标准1：OrchestrationLimitsSchema 全部字段带默认值，只传 stallMinutes 时其余三项保持默认", () => {
    const schema = schemaExport("OrchestrationLimitsSchema");
    expect(parsedData(schema, {})).toEqual(DEFAULT_LIMITS);
    expect(parsedData(schema, { stallMinutes: 5 })).toEqual({ ...DEFAULT_LIMITS, stallMinutes: 5 });
  });

  it("#1028 标准1：OrchestrationLimitsSchema 接受各字段的上下边界值", () => {
    const edges = {
      stallMinutes: 1440, backgroundWaitMinutes: 1440, liaisonWaitMinutes: 1440, parentWaitMinutes: 1440, quotaRelaunchGapMinutes: 1, newGroupGraceSeconds: 0, supervisorIntervalSeconds: 600, gcSweepGapSeconds: 86400,
      accountQuotaCapPct: 1, fiveHourQuotaCapPct: 100, burnBeforeResetHours: 168, borrowMinRemainingPct: 1, quotaMaxStaleSeconds: 86400,
      claimMaxFiles: 1,
      machineMaxLoadPerCore: 10, machineMinAvailableMemPct: 90,
      answerUndoSeconds: 60,
    };
    expect(parsedData(schemaExport("OrchestrationLimitsSchema"), edges)).toEqual(edges);
    const lowest = { ...edges, stallMinutes: 1, backgroundWaitMinutes: 1, liaisonWaitMinutes: 1, parentWaitMinutes: 1, machineMaxLoadPerCore: 0.1, machineMinAvailableMemPct: 1, answerUndoSeconds: 1 };
    expect(parsedData(schemaExport("OrchestrationLimitsSchema"), lowest)).toEqual(lowest);
  });
});

describe("#1028 标准3：limits 非法值被拒（契约层）", () => {
  it.each([
    { label: "stallMinutes = 0", input: { stallMinutes: 0 } },
    { label: "backgroundWaitMinutes = 0", input: { backgroundWaitMinutes: 0 } },
    { label: "超上限 backgroundWaitMinutes = 1441", input: { backgroundWaitMinutes: 1441 } },
    { label: "小数 backgroundWaitMinutes = 1.5", input: { backgroundWaitMinutes: 1.5 } },
    { label: "liaisonWaitMinutes = 0", input: { liaisonWaitMinutes: 0 } },
    { label: "超上限 liaisonWaitMinutes = 1441", input: { liaisonWaitMinutes: 1441 } },
    { label: "小数 liaisonWaitMinutes = 1.5", input: { liaisonWaitMinutes: 1.5 } },
    { label: "parentWaitMinutes = 0", input: { parentWaitMinutes: 0 } },
    { label: "超上限 parentWaitMinutes = 1441", input: { parentWaitMinutes: 1441 } },
    { label: "小数 parentWaitMinutes = 1.5", input: { parentWaitMinutes: 1.5 } },
    { label: "负数 newGroupGraceSeconds = -1", input: { newGroupGraceSeconds: -1 } },
    { label: "小数 quotaRelaunchGapMinutes = 1.5", input: { quotaRelaunchGapMinutes: 1.5 } },
    { label: "超上限 stallMinutes = 2000", input: { stallMinutes: 2000 } },
    { label: "超上限 newGroupGraceSeconds = 3601", input: { newGroupGraceSeconds: 3601 } },
    { label: "超上限 supervisorIntervalSeconds = 601", input: { supervisorIntervalSeconds: 601 } },
    { label: "未知键 stallMinute", input: { stallMinute: 5 } },
  ])("#1028 标准3：OrchestrationLimitsSchema 拒绝 $label", ({ input }) => {
    expect(schemaExport("OrchestrationLimitsSchema").safeParse(input).success).toBe(false);
  });
});

describe("#1028 标准2：mainAhead 监视条目补默认值与按 id 判重（契约层）", () => {
  it("#1028 标准2：只给 id / repoDir / deployedDir 时补齐 remote、branch 与默认过滤规则", () => {
    expect(parsedData(schemaExport("MainAheadWatchEntrySchema"), DEMO_WATCH)).toEqual({
      ...DEMO_WATCH, remote: "origin", branch: "main", ignorePatterns: ["docs/**", "*.md"],
    });
    const custom = { ...DEMO_WATCH, ignorePatterns: ["docs/**", "README.md"] };
    expect(parsedData(schemaExport("MainAheadWatchTableSchema"), [custom])).toEqual([
      { ...custom, remote: "origin", branch: "main" },
    ]);
  });

  it("#1028 标准2：MainAheadWatchTableSchema 遇到重复 id 时拒绝，id 不同时通过", () => {
    const table = schemaExport("MainAheadWatchTableSchema");
    const other = { ...DEMO_WATCH, id: "other" };
    expect(table.safeParse([DEMO_WATCH, other]).success).toBe(true);
    expect(table.safeParse([DEMO_WATCH, { ...other, id: "demo" }]).success).toBe(false);
  });

  it.each([
    { label: "缺 repoDir", input: { id: "demo", deployedDir: "/srv/deploy/demo" } },
    { label: "缺 deployedDir", input: { id: "demo", repoDir: "/srv/repos/demo" } },
    { label: "未知键 repoPath", input: { ...DEMO_WATCH, repoPath: "/srv/repos/demo" } },
    { label: "ignorePatterns 含空字符串", input: { ...DEMO_WATCH, ignorePatterns: ["docs/**", ""] } },
  ])("#1028 标准3：MainAheadWatchEntrySchema 拒绝 $label", ({ input }) => {
    expect(schemaExport("MainAheadWatchEntrySchema").safeParse(input).success).toBe(false);
  });
});
