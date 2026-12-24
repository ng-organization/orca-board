// #1148 验收测试（标准 2：[limits] 账号 5 键、默认表完整性核对与目录文件上限；
// 标准 1 配置加载期对接号硬禁借双保险与跨角色重叠告警）。
//
// 预期导出路径与精确签名：
// - @orca-board/contract (packages/contract/src/config/workflow.ts)：
//   DEFAULT_ORCHESTRATION_LIMITS 与 OrchestrationLimitsSchema 同步追加 5 个整数键：
//     accountQuotaCapPct (1..100, 默认 100) / fiveHourQuotaCapPct (1..100, 默认 90) /
//     burnBeforeResetHours (0..168, 默认 12) / borrowMinRemainingPct (1..100, 默认 10) /
//     quotaMaxStaleSeconds (60..86400, 默认 1800)
// - @orca-board/host-runtime (packages/host-runtime/src/config/orchestration-tables.toml & orchestration-config.ts)：
//   1. orchestration-tables.toml 的 [limits] 显式写全上述 5 个 snake_case 键，解析结果与 DEFAULT_ORCHESTRATION_LIMITS 逐字段一致；
//   2. loadOrchestrationConfig(options) 支持可选测试注入项 defaultsToml?: string 与 defaultsSource?: string
//      （默认 "orchestration-tables.toml"）；当默认表 [limits] 缺任一已知键时抛 OrchestrationConfigError 并报默认表精确 source:line；
//   3. 对接号硬禁借：套用 ORCA_ROLE_LIAISON_ACCOUNT 环境变量之后，凡出现在 roles.liaison（主配置或备选）
//      account_alias 中的短名，若对应 [[account_bindings]] 声明 lendable = true 直接抛 OrchestrationConfigError 报精确行号；
//      若其他角色池内直接写了与对接重叠的短名，加载时通过可选 options.logger?.warn 或 options.onWarning 输出一条结构化告警。
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_ORCHESTRATION_LIMITS, OrchestrationLimitsSchema } from "@orca-board/contract";
import { expect, it } from "vitest";
import {
  ORCHESTRATION_DEFAULTS_TOML_PATH,
  OrchestrationConfigError,
  loadOrchestrationConfig,
  type OrchestrationConfigIssue,
} from "../index.ts";

const OVERRIDE_PATH = "/virtual/orca-1148/orchestration.toml";
const FAKE_DEFAULTS_SOURCE = "orchestration-tables.toml";
const CONTRACT_CONFIG_DIR = resolve(import.meta.dirname, "../../../contract/src/config");

const EXPECTED_ALL_LIMITS = {
  stallMinutes: 20, backgroundWaitMinutes: 60, quotaRelaunchGapMinutes: 10, newGroupGraceSeconds: 180, supervisorIntervalSeconds: 30, gcSweepGapSeconds: 300,
  accountQuotaCapPct: 100, fiveHourQuotaCapPct: 90, burnBeforeResetHours: 12, borrowMinRemainingPct: 10, quotaMaxStaleSeconds: 1800,
  claimMaxFiles: 60,
  machineMaxLoadPerCore: 1.5, machineMinAvailableMemPct: 15,
} as const;

const NEW_LIMIT_TOML_KEYS = [
  "account_quota_cap_pct", "five_hour_quota_cap_pct", "burn_before_reset_hours",
  "borrow_min_remaining_pct", "quota_max_stale_seconds",
] as const;

const OUT_OF_RANGE_CASES: readonly { readonly label: string; readonly line: string; readonly path: string }[] = [
  { label: "account_quota_cap_pct = 0", line: "account_quota_cap_pct = 0", path: "limits.account_quota_cap_pct" },
  { label: "account_quota_cap_pct = 101", line: "account_quota_cap_pct = 101", path: "limits.account_quota_cap_pct" },
  { label: "five_hour_quota_cap_pct = 0", line: "five_hour_quota_cap_pct = 0", path: "limits.five_hour_quota_cap_pct" },
  { label: "five_hour_quota_cap_pct = 101", line: "five_hour_quota_cap_pct = 101", path: "limits.five_hour_quota_cap_pct" },
  { label: "five_hour_quota_cap_pct = 85.5", line: "five_hour_quota_cap_pct = 85.5", path: "limits.five_hour_quota_cap_pct" },
  { label: "burn_before_reset_hours = -1", line: "burn_before_reset_hours = -1", path: "limits.burn_before_reset_hours" },
  { label: "burn_before_reset_hours = 169", line: "burn_before_reset_hours = 169", path: "limits.burn_before_reset_hours" },
  { label: "borrow_min_remaining_pct = 0", line: "borrow_min_remaining_pct = 0", path: "limits.borrow_min_remaining_pct" },
  { label: "borrow_min_remaining_pct = 101", line: "borrow_min_remaining_pct = 101", path: "limits.borrow_min_remaining_pct" },
  { label: "quota_max_stale_seconds = 59", line: "quota_max_stale_seconds = 59", path: "limits.quota_max_stale_seconds" },
  { label: "quota_max_stale_seconds = 86401", line: "quota_max_stale_seconds = 86401", path: "limits.quota_max_stale_seconds" },
];

function lineOf(lines: readonly string[], needle: string): number {
  const idx = lines.indexOf(needle);
  if (idx < 0) throw new Error(`测试数据中找不到行：${needle}`);
  return idx + 1;
}

function callLoad(options: Readonly<Record<string, unknown>>): Promise<unknown> {
  return Promise.resolve<unknown>(Reflect.apply(loadOrchestrationConfig, undefined, [options]));
}

async function expectConfigError(options: Readonly<Record<string, unknown>>): Promise<readonly OrchestrationConfigIssue[]> {
  let caught: unknown = null;
  try {
    await callLoad(options);
  } catch (err: unknown) {
    caught = err;
  }
  if (!(caught instanceof OrchestrationConfigError)) {
    const actual = caught instanceof Error ? `${caught.name}: ${caught.message}` : "加载成功";
    throw new Error(`预期抛出 OrchestrationConfigError，实际是：${actual}`);
  }
  return caught.issues;
}

it("#1148 标准 2：DEFAULT_ORCHESTRATION_LIMITS、OrchestrationLimitsSchema 与默认表解析结果逐字段一致", async () => {
  expect(DEFAULT_ORCHESTRATION_LIMITS).toEqual(EXPECTED_ALL_LIMITS);
  expect(OrchestrationLimitsSchema.parse({})).toEqual(EXPECTED_ALL_LIMITS);
  const defaultsRaw = readFileSync(ORCHESTRATION_DEFAULTS_TOML_PATH, "utf8");
  for (const key of NEW_LIMIT_TOML_KEYS) {
    expect(defaultsRaw, `默认表缺少 ${key}`).toMatch(new RegExp(`^${key}\\s*=`, "mu"));
  }
  const loaded = await loadOrchestrationConfig();
  expect(loaded.limits).toEqual(DEFAULT_ORCHESTRATION_LIMITS);
});

it("#1148 标准 2：5 个新键的上下边界合法值均可通过加载", async () => {
  const low = await loadOrchestrationConfig({
    localOverridePath: OVERRIDE_PATH,
    localOverrideToml: ["[limits]", "account_quota_cap_pct = 1", "five_hour_quota_cap_pct = 1", "burn_before_reset_hours = 0", "borrow_min_remaining_pct = 1", "quota_max_stale_seconds = 60", ""].join("\n"),
  });
  expect(low.limits).toEqual({
    ...EXPECTED_ALL_LIMITS, accountQuotaCapPct: 1, fiveHourQuotaCapPct: 1,
    burnBeforeResetHours: 0, borrowMinRemainingPct: 1, quotaMaxStaleSeconds: 60,
  });
  const high = await loadOrchestrationConfig({
    localOverridePath: OVERRIDE_PATH,
    localOverrideToml: ["[limits]", "account_quota_cap_pct = 100", "five_hour_quota_cap_pct = 100", "burn_before_reset_hours = 168", "borrow_min_remaining_pct = 100", "quota_max_stale_seconds = 86400", ""].join("\n"),
  });
  expect(high.limits).toEqual({
    ...EXPECTED_ALL_LIMITS, accountQuotaCapPct: 100, fiveHourQuotaCapPct: 100,
    burnBeforeResetHours: 168, borrowMinRemainingPct: 100, quotaMaxStaleSeconds: 86400,
  });
});

it("#1148 标准 2：默认表 [limits] 缺任一已知键时报默认表精确 source:line", async () => {
  const baseLines = readFileSync(ORCHESTRATION_DEFAULTS_TOML_PATH, "utf8").split(/\r?\n/u);
  const strippedLines = baseLines.filter((line) => !/^five_hour_quota_cap_pct\s*=/u.test(line));
  const limitsHeaderLine = lineOf(strippedLines, "[limits]");
  const issues = await expectConfigError({ defaultsToml: `${strippedLines.join("\n")}\n`, defaultsSource: FAKE_DEFAULTS_SOURCE });
  const matched = issues.find((issue) => issue.path === "limits.five_hour_quota_cap_pct");
  expect(matched, JSON.stringify(issues)).toBeDefined();
  expect(matched?.source).toBe(FAKE_DEFAULTS_SOURCE);
  expect(matched?.line ?? 0).toBeGreaterThanOrEqual(limitsHeaderLine);
  expect(matched?.line ?? 0).toBeLessThanOrEqual(strippedLines.length);
});

it.each(OUT_OF_RANGE_CASES)("#1148 标准 2：覆盖越界 $label 报覆盖文件精确 source:line", async ({ line, path }) => {
  const lines = ["# override for #1148", "", "[limits]", line, ""];
  const issues = await expectConfigError({ localOverridePath: OVERRIDE_PATH, localOverrideToml: lines.join("\n") });
  expect(issues[0]?.source).toBe(OVERRIDE_PATH);
  expect(issues[0]?.line).toBe(lineOf(lines, line));
  expect(issues[0]?.path).toBe(path);
});

it("#1148 标准 2：packages/contract/src/config/ 未新增任何文件（总数 <= 24，非测试 <= 12，登记用的小文件不计）", () => {
  const files = readdirSync(CONTRACT_CONFIG_DIR, { withFileTypes: true }).filter((entry) => entry.isFile() && !/\.part(?:\.test)?\.ts$/u.test(entry.name)).map((entry) => entry.name);
  const nonTests = files.filter((name) => !/\.test\.tsx?$/u.test(name));
  expect(files.length, files.join(", ")).toBeLessThanOrEqual(24);
  expect(nonTests.length, nonTests.join(", ")).toBeLessThanOrEqual(12);
});

it("#1148 标准 1：roles.liaison 短名对应绑定设 lendable = true 时抛 OrchestrationConfigError 报精确行号", async () => {
  const lines = [
    "# override", "", "[roles.liaison]", 'account_alias = "liaison-main"', "",
    "[[account_bindings]]", 'machine_id = "m1"', 'account_alias = "liaison-main"',
    'adapter = "cswap"', 'account_ref = "1"', "lendable = true", "",
  ];
  const issues = await expectConfigError({ localOverridePath: OVERRIDE_PATH, localOverrideToml: lines.join("\n") });
  const hit = issues.find((issue) => issue.source === OVERRIDE_PATH && issue.line !== null);
  expect(hit, JSON.stringify(issues)).toBeDefined();
  expect(hit?.line ?? 0).toBeGreaterThanOrEqual(lineOf(lines, "[[account_bindings]]"));
  expect(hit?.line ?? 0).toBeLessThanOrEqual(lineOf(lines, "lendable = true"));
});

it("#1148 标准 1：套用 ORCA_ROLE_LIAISON_ACCOUNT 环境变量后，对应绑定设 lendable = true 同样报精确行号", async () => {
  const lines = [
    "# override", "", "[[account_bindings]]", 'machine_id = "m1"', 'account_alias = "liaison-env"',
    'adapter = "cswap"', 'account_ref = "2"', "lendable = true", "",
  ];
  const issues = await expectConfigError({
    localOverridePath: OVERRIDE_PATH, localOverrideToml: lines.join("\n"), env: { ORCA_ROLE_LIAISON_ACCOUNT: "liaison-env" },
  });
  const hit = issues.find((issue) => issue.source === OVERRIDE_PATH && issue.line !== null);
  expect(hit, JSON.stringify(issues)).toBeDefined();
  expect(hit?.line ?? 0).toBeGreaterThanOrEqual(lineOf(lines, "[[account_bindings]]"));
  expect(hit?.line ?? 0).toBeLessThanOrEqual(lineOf(lines, "lendable = true"));
});

it("#1148 标准 1：其他角色池内直接写了与对接重叠的短名时正常加载并输出一条结构化告警", async () => {
  const capturedWarnings: string[] = [];
  const lines = [
    "[roles.liaison]", 'account_alias = "liaison-shared"', "",
    "[roles.worker]", 'account_alias = ["worker-a", "liaison-shared"]', "",
    "[[account_bindings]]", 'machine_id = "m1"', 'account_alias = "liaison-shared"', 'adapter = "cswap"', 'account_ref = "1"', "",
  ];
  const config = await callLoad({
    localOverridePath: OVERRIDE_PATH, localOverrideToml: lines.join("\n"),
    onWarning: (warning: unknown) => { capturedWarnings.push(JSON.stringify(warning)); },
    logger: { warn: (event: string, fields?: Record<string, unknown>) => { capturedWarnings.push(JSON.stringify({ event, fields })); } },
  });
  const roles: unknown = typeof config === "object" && config !== null ? Reflect.get(config, "roles") : [];
  expect(roles).toEqual(expect.arrayContaining([expect.objectContaining({ id: "liaison", accountAlias: "liaison-shared" })]));
  const joined = capturedWarnings.join("\n");
  expect(joined).toContain("liaison-shared");
  expect(joined).toContain("worker");
});
