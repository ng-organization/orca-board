// 验收测试：#974（#972 对话额度 1/4）第 2 条——白名单解析与防泄露门禁（含埋错验证）。
// 只看导出接口的外部行为：新导出一律经包入口命名空间按名字取，工人动手前类型检查照样过、运行时明确红在「导出未实现」。
// 造数里的邮箱、家目录、组织名都是假隐私串；状态栏 JSON 照 Claude Code statusLine 的 stdin 结构造。
import { describe, expect, it } from "vitest";
import * as contractNamespace from "../index.ts";

type AnyFn = (...args: readonly unknown[]) => unknown;

function leafFn(name: string): AnyFn {
  const value: unknown = Reflect.get(contractNamespace, name);
  if (typeof value !== "function") {
    throw new Error(`${name} is not exported from @orca-board/contract (#974 session quota leaf)`);
  }
  return (...args) => {
    const result: unknown = Reflect.apply(value, undefined, args);
    return result;
  };
}

const NOW_ISO = "2026-12-20T10:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const SESSION_ID = "0195c8b4-7d1e-7a2b-9c3d-4e5f60718293";
const FAKE_HOME = "/Users/quota-tester";
const LEAK_EMAIL = "quota.tester@example.test";
const LEAK_ORG = "Quota Tester Org";
const FIVE_HOUR_RESET_SEC = Date.UTC(2026, 11, 20, 15) / 1000;
const SEVEN_DAY_RESET_SEC = Date.UTC(2026, 11, 25) / 1000;
const RECORD_KEYS = ["fiveHour", "receivedAt", "schemaVersion", "sessionId", "sevenDay"];

type RateWindow = Readonly<Record<string, unknown>>;

/** 一份完整的 statusLine stdin：除额度外全是不该落盘的东西（工作目录、对话文件路径、模型、费用、账号邮箱、本机家目录）。 */
function statusLinePayload(rateLimits: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> {
  return {
    hook_event_name: "Status",
    session_id: SESSION_ID,
    transcript_path: `${FAKE_HOME}/.claude/projects/-Users-quota-tester-demo/${SESSION_ID}.jsonl`,
    cwd: `${FAKE_HOME}/demo`,
    model: { id: "claude-opus-5-5", display_name: "Opus 5.5" },
    workspace: { current_dir: `${FAKE_HOME}/demo`, project_dir: `${FAKE_HOME}/demo` },
    version: "3.1.0",
    output_style: { name: "default" },
    cost: { total_cost_usd: 1.23, total_duration_ms: 4567, total_lines_added: 12, total_lines_removed: 3 },
    account: { email: LEAK_EMAIL, organization: LEAK_ORG, home: FAKE_HOME },
    ...(rateLimits !== undefined ? { rate_limits: rateLimits } : {}),
  };
}

const FIVE_HOUR: RateWindow = { used_percentage: 23.5, resets_at: FIVE_HOUR_RESET_SEC, owner_email: LEAK_EMAIL };
const SEVEN_DAY: RateWindow = { used_percentage: 41.2, resets_at: SEVEN_DAY_RESET_SEC, cache_dir: `${FAKE_HOME}/.cache` };

function parse(raw: unknown): unknown {
  return leafFn("parseSessionQuotaFromStatusLinePayload")(raw, NOW_ISO);
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

/** 窗口统一成 { status, usedPct, resetsAtMs }，ISO 写法带不带毫秒都认；同时带出窗口自身的全部键。 */
function windowView(value: unknown): Record<string, unknown> {
  const resetsAt = field(value, "resetsAt");
  return {
    keys: typeof value === "object" && value !== null ? Object.keys(value).sort() : null,
    status: field(value, "status"),
    usedPct: field(value, "usedPct"),
    resetsAtMs: typeof resetsAt === "string" && resetsAt.endsWith("Z") ? Date.parse(resetsAt) : resetsAt,
  };
}

describe("#974 验收 2① 完整 statusLine JSON 只留 5 个白名单字段，序列化后过防泄露检查为空", () => {
  it("#974 验收 2① 记录只有 schemaVersion/sessionId/receivedAt/fiveHour/sevenDay，窗口只有 status/usedPct/resetsAt", () => {
    const record = parse(statusLinePayload({ five_hour: FIVE_HOUR, seven_day: SEVEN_DAY }));
    expect(typeof record === "object" && record !== null ? Object.keys(record).sort() : record).toEqual(RECORD_KEYS);
    expect(field(record, "schemaVersion")).toBe(1);
    expect(field(record, "sessionId")).toBe(SESSION_ID);
    expect(field(record, "receivedAt")).toBe(NOW_ISO);
    const windowKeys = ["resetsAt", "status", "usedPct"];
    expect(windowView(field(record, "fiveHour"))).toEqual({ keys: windowKeys, status: "measured", usedPct: 23.5, resetsAtMs: FIVE_HOUR_RESET_SEC * 1000 });
    expect(windowView(field(record, "sevenDay"))).toEqual({ keys: windowKeys, status: "measured", usedPct: 41.2, resetsAtMs: SEVEN_DAY_RESET_SEC * 1000 });
  });

  it("#974 验收 2① 序列化后不含邮箱、家目录、组织名、模型、费用，findQuotaLeakViolations 返回空、assertNoQuotaLeak 不抛", () => {
    const serialized = JSON.stringify(parse(statusLinePayload({ five_hour: FIVE_HOUR, seven_day: SEVEN_DAY })));
    const forbidden = [LEAK_EMAIL, FAKE_HOME, LEAK_ORG, "claude-opus-5-5", "Opus", "total_cost_usd", "jsonl", "demo"];
    expect(forbidden.filter((text) => serialized.includes(text))).toEqual([]);
    expect(leafFn("findQuotaLeakViolations")(serialized)).toEqual([]);
    expect(leafFn("findQuotaLeakViolations")(serialized, [FAKE_HOME])).toEqual([]);
    expect(() => leafFn("assertNoQuotaLeak")(serialized, [FAKE_HOME])).not.toThrow();
  });
});

describe("#974 验收 2② 单窗、无额度、双窗无效、resets_at 毫秒误传或超范围", () => {
  it("#974 验收 2② 只报 5 小时：sevenDay 记 not_reported", () => {
    const record = parse(statusLinePayload({ five_hour: FIVE_HOUR }));
    expect(windowView(field(record, "fiveHour"))).toMatchObject({ status: "measured", usedPct: 23.5 });
    expect(field(record, "sevenDay")).toEqual({ status: "not_reported" });
  });

  it("#974 验收 2② 只报 7 天：fiveHour 记 not_reported", () => {
    const record = parse(statusLinePayload({ seven_day: SEVEN_DAY }));
    expect(field(record, "fiveHour")).toEqual({ status: "not_reported" });
    expect(windowView(field(record, "sevenDay"))).toMatchObject({ status: "measured", usedPct: 41.2 });
  });

  it("#974 验收 2② 没有 rate_limits 返回 null", () => {
    expect(parse(statusLinePayload(undefined))).toBeNull();
  });

  it.each([
    { label: "两条都缺 used_percentage", rateLimits: { five_hour: { resets_at: FIVE_HOUR_RESET_SEC }, seven_day: { resets_at: SEVEN_DAY_RESET_SEC } } },
    { label: "两条都是字符串百分比", rateLimits: { five_hour: { used_percentage: "23.5" }, seven_day: { used_percentage: "41.2" } } },
    { label: "两条都是非有限数", rateLimits: { five_hour: { used_percentage: Number.NaN }, seven_day: { used_percentage: Number.POSITIVE_INFINITY } } },
    { label: "两条都不是对象", rateLimits: { five_hour: "23.5", seven_day: null } },
    { label: "rate_limits 是空对象", rateLimits: {} },
  ])("#974 验收 2② 双窗无效返回 null：$label", ({ rateLimits }) => {
    expect(parse(statusLinePayload(rateLimits))).toBeNull();
  });

  it.each([
    { label: "毫秒误当秒", resetsAt: FIVE_HOUR_RESET_SEC * 1000 },
    { label: "早于 2020-01-01", resetsAt: 1_000_000_000 },
    { label: "晚于 2100-01-01", resetsAt: 5_000_000_000 },
    { label: "负数", resetsAt: -1 },
  ])("#974 验收 2② resets_at $label 规范为 null，窗口照样按 measured 记百分比", ({ resetsAt }) => {
    const record = parse(statusLinePayload({ five_hour: { used_percentage: 50, resets_at: resetsAt }, seven_day: SEVEN_DAY }));
    expect(windowView(field(record, "fiveHour"))).toEqual({ keys: ["resetsAt", "status", "usedPct"], status: "measured", usedPct: 50, resetsAtMs: null });
  });
});

const LEAKY_TEXTS: readonly { readonly label: string; readonly text: string }[] = [
  { label: "邮箱", text: `{"note":"${LEAK_EMAIL}"}` },
  { label: "macOS 家目录", text: '{"cwd":"/Users/alice/projects/demo"}' },
  { label: "Linux 家目录", text: '{"cwd":"/home/bob/work"}' },
  { label: "Windows 家目录（原样）", text: "cwd=C:\\Users\\carol\\repo" },
  { label: "Windows 家目录（JSON 转义后）", text: JSON.stringify({ cwd: "C:\\Users\\carol\\repo" }) },
];

describe("#974 验收 2③ 防泄露门禁：含邮箱或家目录路径的文本必然报错", () => {
  it.each(LEAKY_TEXTS)("#974 验收 2③ $label：findQuotaLeakViolations 非空、assertNoQuotaLeak 抛错", ({ text }) => {
    const violations = leafFn("findQuotaLeakViolations")(text);
    expect(Array.isArray(violations) ? violations.length : violations).toBeGreaterThan(0);
    expect(() => leafFn("assertNoQuotaLeak")(text)).toThrow();
  });

  it("#974 验收 2③ 显式传入的家目录前缀（非通用位置）命中即报错", () => {
    const extraHome = "/srv/people/erin";
    const text = JSON.stringify({ note: `${extraHome}/scratch/output.log` });
    const violations = leafFn("findQuotaLeakViolations")(text, [extraHome]);
    expect(Array.isArray(violations) ? violations.length : violations).toBeGreaterThan(0);
    expect(() => leafFn("assertNoQuotaLeak")(text, [extraHome])).toThrow();
  });

  it("#974 验收 2③ 埋错：去掉白名单把整份 stdin 原样落盘，门禁必红", () => {
    const unfiltered = JSON.stringify(statusLinePayload({ five_hour: FIVE_HOUR, seven_day: SEVEN_DAY }));
    const violations = leafFn("findQuotaLeakViolations")(unfiltered, [FAKE_HOME]);
    expect(Array.isArray(violations) ? violations.length : violations).toBeGreaterThan(0);
    expect(() => leafFn("assertNoQuotaLeak")(unfiltered, [FAKE_HOME])).toThrow();
  });

  it("#974 验收 2③ 埋错：白名单记录里混进一个家目录或邮箱字段，门禁必红", () => {
    const record = parse(statusLinePayload({ five_hour: FIVE_HOUR, seven_day: SEVEN_DAY }));
    const base = typeof record === "object" && record !== null ? record : {};
    for (const injected of [{ cwd: `${FAKE_HOME}/demo` }, { account: LEAK_EMAIL }]) {
      const text = JSON.stringify({ ...base, ...injected });
      expect(() => leafFn("assertNoQuotaLeak")(text)).toThrow();
    }
  });

  it("#974 验收 2③ 干净的额度文本不报错", () => {
    const clean = JSON.stringify({ schemaVersion: 1, sessionId: SESSION_ID, receivedAt: NOW_ISO, fiveHour: { status: "not_reported" }, sevenDay: { status: "not_reported" } });
    expect(leafFn("findQuotaLeakViolations")(clean)).toEqual([]);
    expect(() => leafFn("assertNoQuotaLeak")(clean)).not.toThrow();
  });
});

describe("#974 验收 2④ isValidSessionQuotaId 拒绝 . / - 开头、含 .. 或路径分隔符", () => {
  it.each([".hidden", "-dash", "..", "../etc", "a..b", "a/b", "a/../b", "a\\b", "/abs"])("#974 验收 2④ 拒绝 %j", (id) => {
    expect(leafFn("isValidSessionQuotaId")(id)).toBe(false);
  });

  it("#974 验收 2④ 接受 Claude Code 的 UUID 样会话 id", () => {
    expect(leafFn("isValidSessionQuotaId")(SESSION_ID)).toBe(true);
  });
});

describe("#974 验收 2⑤ isQuotaWindowReset 区分未到、已过重置点、resetsAt 为 null 与非 measured 窗口", () => {
  const measured = (resetsAt: string | null): Record<string, unknown> => ({ status: "measured", usedPct: 85, resetsAt });

  it.each([
    { label: "未到重置点", window: measured(new Date(NOW_MS + 60_000).toISOString()), expected: false },
    { label: "刚好到重置点", window: measured(NOW_ISO), expected: true },
    { label: "已过重置点", window: measured(new Date(NOW_MS - 60_000).toISOString()), expected: true },
    { label: "resetsAt 为 null", window: measured(null), expected: false },
    { label: "not_reported 窗口", window: { status: "not_reported" }, expected: false },
    { label: "unlimited 窗口", window: { status: "unlimited" }, expected: false },
    { label: "unavailable 窗口", window: { status: "unavailable", reason: "no_data" }, expected: false },
  ])("#974 验收 2⑤ $label", ({ window, expected }) => {
    expect(leafFn("isQuotaWindowReset")(window, NOW_MS)).toBe(expected);
  });
});
