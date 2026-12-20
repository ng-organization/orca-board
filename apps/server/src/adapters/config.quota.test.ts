// 验收测试：#769（#738 额度页 3/5）标准 5——服务端 [quota] 段与按机器 id 的 [accounts.<machineId>.<provider>] 短名映射校验。
// 只看配置加载对外的结果；载入后的 [quota] 字段名兼容 snake_case 与 camelCase 两种写法。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { DEFAULTS_TOML_PATH } from "@orca-board/host-runtime";
import { parse as parseToml } from "smol-toml";
import { expect, it } from "vitest";
import { ConfigValidationError, loadServerConfig } from "./config.ts";
import { PartialOverrideConfigSchema, RawConfigSchema, mergeRawConfigObjects } from "./config-schema.ts";

type UnknownRecord = Readonly<Record<string, unknown>>;

const QUOTA_FIELDS = [
  { toml: "cache_ttl_seconds", camel: "cacheTtlSeconds", fallback: 180, min: 30, max: 3600 },
  { toml: "min_refresh_interval_seconds", camel: "minRefreshIntervalSeconds", fallback: 30, min: 5, max: 300 },
  { toml: "timeout_seconds", camel: "timeoutSeconds", fallback: 30, min: 3, max: 60 },
] as const;

type QuotaField = (typeof QUOTA_FIELDS)[number];

const ACCOUNTS_TOML = [
  "# fake short names and fake account numbers only",
  "[accounts.m1.claude_code]",
  'claude-main = "1"',
  'claude-ultra = "2"',
  "",
  "[accounts.m1.agy]",
  'agy-lead = "1"',
  'agy-worker = "2"',
].join("\n");

const HOST_RUNTIME_SRC = resolve(import.meta.dirname, "../../../../packages/host-runtime/src");

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null;
}

function readPath(value: unknown, keys: readonly string[]): unknown {
  return keys.reduce<unknown>((node, key) => (isRecord(node) ? node[key] : undefined), value);
}

function loadWith(toml: string | null): ReturnType<typeof loadServerConfig> {
  return loadServerConfig({ env: { ORCA_HOME: "/tmp/orca-quota-config-test" }, readFileText: () => toml });
}

function captureConfigError(toml: string): ConfigValidationError | null {
  try {
    loadWith(toml);
  } catch (err: unknown) {
    if (err instanceof ConfigValidationError) {
      return err;
    }
    throw err;
  }
  return null;
}

function quotaSettings(toml: string | null): Record<string, unknown> {
  const quota: unknown = Reflect.get(loadWith(toml), "quota");
  const read = (field: QuotaField): unknown => (isRecord(quota) ? (quota[field.toml] ?? quota[field.camel]) : undefined);
  return Object.fromEntries(QUOTA_FIELDS.map((field) => [field.toml, read(field)]));
}

function expectedQuota(overrides: Readonly<Record<string, number>> = {}): Record<string, number> {
  return Object.fromEntries(QUOTA_FIELDS.map((field) => [field.toml, overrides[field.toml] ?? field.fallback]));
}

function mergedWithDefaults(toml: string): Record<string, unknown> {
  return mergeRawConfigObjects(parseToml(readFileSync(DEFAULTS_TOML_PATH, "utf8")), parseToml(toml));
}

function findAccountTable(config: unknown, machineId: string, provider: string): UnknownRecord {
  const tables = isRecord(config) ? Object.values(config) : [];
  const table = tables.map((value) => readPath(value, [machineId, provider])).find(isRecord);
  return table ?? {};
}

function shortNameToNumber(table: UnknownRecord, shortName: string): string | null {
  const value = table[shortName];
  return typeof value === "string" || typeof value === "number" ? String(value) : null;
}

function numberToShortNames(table: UnknownRecord, accountNumber: string): readonly string[] {
  return Object.keys(table).filter((shortName) => shortNameToNumber(table, shortName) === accountNumber);
}

function listFilesRecursive(dir: string): readonly string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? listFilesRecursive(full) : [full];
  });
}

it("#769 标准 5：没有 config.toml 时 [quota] 自动填充默认 180 / 30 / 30", () => {
  expect(quotaSettings(null)).toEqual(expectedQuota());
});

it("#769 标准 5：config.toml 不写 [quota] 时同样填充默认 180 / 30 / 30", () => {
  expect(quotaSettings(["[server]", "activity_throttle_ms = 250"].join("\n"))).toEqual(expectedQuota());
});

it("#769 标准 5：[quota] 只写一项时其余项仍取默认", () => {
  const toml = ["[quota]", "cache_ttl_seconds = 600"].join("\n");
  expect(PartialOverrideConfigSchema.safeParse(parseToml(toml)).success).toBe(true);
  expect(quotaSettings(toml)).toEqual(expectedQuota({ cache_ttl_seconds: 600 }));
});

it.each(QUOTA_FIELDS.flatMap((field) => [
  { field: field.toml, value: field.min },
  { field: field.toml, value: field.max },
]))("#769 标准 5：[quota].$field = $value 落在允许范围边界上可以通过", ({ field, value }) => {
  expect(quotaSettings(["[quota]", `${field} = ${String(value)}`].join("\n"))).toEqual(
    expectedQuota({ [field]: value }),
  );
});

it.each(QUOTA_FIELDS.flatMap((field) => [
  { field: field.toml, value: field.min - 1, min: field.min, max: field.max },
  { field: field.toml, value: field.max + 1, min: field.min, max: field.max },
]))("#769 标准 5：[quota].$field = $value 超出范围时报出 TOML 行号与修法提示", ({ field, value, min, max }) => {
  const toml = ["# quota override", "[quota]", `${field} = ${String(value)}`].join("\n");
  const issue = captureConfigError(toml)?.issues.find((item) => item.path === `quota.${field}`);
  expect(issue?.line).toBe(3);
  expect(issue?.hint.trim().length ?? 0).toBeGreaterThan(0);
  const advice = `${issue?.message ?? ""} ${issue?.hint ?? ""}`;
  expect(advice).toContain(String(min));
  expect(advice).toContain(String(max));
});

it("#769 标准 5：合法 [accounts.m1.claude_code] 与 [accounts.m1.agy] 短名映射通过 PartialOverrideConfigSchema 与 RawConfigSchema", () => {
  expect(RawConfigSchema.safeParse(mergedWithDefaults("")).success).toBe(true);
  expect(PartialOverrideConfigSchema.safeParse(parseToml(ACCOUNTS_TOML)).success).toBe(true);
  expect(RawConfigSchema.safeParse(mergedWithDefaults(ACCOUNTS_TOML)).success).toBe(true);
  expect(captureConfigError(ACCOUNTS_TOML)).toBeNull();
});

it("#769 标准 5：按机器 id 的短名映射可从校验后的配置正查（短名→编号）与反查（编号→短名）", () => {
  const parsed = RawConfigSchema.safeParse(mergedWithDefaults(ACCOUNTS_TOML));
  const claude = findAccountTable(parsed.data, "m1", "claude_code");
  const agy = findAccountTable(parsed.data, "m1", "agy");
  expect(shortNameToNumber(claude, "claude-main")).toBe("1");
  expect(shortNameToNumber(agy, "agy-worker")).toBe("2");
  expect(numberToShortNames(claude, "2")).toEqual(["claude-ultra"]);
  expect(numberToShortNames(agy, "1")).toEqual(["agy-lead"]);
});

it("#769 标准 5：loadServerConfig 载入后的服务端配置带出 m1 的短名映射，可正查与反查", () => {
  const config = loadWith(ACCOUNTS_TOML);
  const agy = findAccountTable(config, "m1", "agy");
  expect(shortNameToNumber(agy, "agy-lead")).toBe("1");
  expect(numberToShortNames(agy, "2")).toEqual(["agy-worker"]);
  expect(numberToShortNames(findAccountTable(config, "m1", "claude_code"), "1")).toEqual(["claude-main"]);
});

it.each([
  { form: "内联表", toml: ["[providers.claude_code]", 'account_names = { claude-main = "1" }'].join("\n") },
  { form: "子表", toml: ["[providers.agy.account_names]", 'agy-lead = "1"'].join("\n") },
])("#769 标准 5：拒绝另起 providers.*.account_names（$form）", ({ toml }) => {
  expect(captureConfigError(toml)).toBeInstanceOf(ConfigValidationError);
});

it("#769 标准 5：quota_command 留在服务端配置，packages/host-runtime 源码里不出现 quota_command", () => {
  const config = loadWith(["[providers.agy]", 'quota_command = ["example-quota-tool", "--json"]'].join("\n"));
  expect(readPath(config, ["providers", "agy", "quota_command"])).toEqual(["example-quota-tool", "--json"]);
  const leaked = listFilesRecursive(HOST_RUNTIME_SRC)
    .filter((file) => file.endsWith(".ts"))
    .filter((file) => /\bquota_command\b/u.test(readFileSync(file, "utf8")));
  expect(leaked).toEqual([]);
});

it("#979: [quota].session_self_reported_stale_seconds defaults to 900 and enforces 60..86400", () => {
  expect(loadWith(null).quota.session_self_reported_stale_seconds).toBe(900);
  expect(loadWith(["[quota]", "session_self_reported_stale_seconds = 60"].join("\n")).quota.session_self_reported_stale_seconds).toBe(60);
  expect(loadWith(["[quota]", "session_self_reported_stale_seconds = 86400"].join("\n")).quota.session_self_reported_stale_seconds).toBe(86400);
  for (const invalid of [59, 86401]) {
    const toml = ["# quota override", "[quota]", `session_self_reported_stale_seconds = ${String(invalid)}`].join("\n");
    const issue = captureConfigError(toml)?.issues.find((item) => item.path === "quota.session_self_reported_stale_seconds");
    expect(issue?.line).toBe(3);
    expect(`${issue?.message ?? ""} ${issue?.hint ?? ""}`).toContain("60");
    expect(`${issue?.message ?? ""} ${issue?.hint ?? ""}`).toContain("86400");
  }
});
