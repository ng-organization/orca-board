// #770 验收测试用的造数（#738 额度页 4/5）：三种查额度命令的 stdout 和配置里的短名表。
// 结构照 ADR 0027 与 PR #780 的识别顺序：公开标准格式（orcaQuotaSchemaVersion: 1）、
// cswap list --json（schemaVersion: 1，无 backend）、agy-swap list --json（schemaVersion: 1，带 backend 与 gemini-* / 3p-* 桶）。
// 一律假编号、假短名、假邮箱；故意在 email、alias、organizationName、cwd、runningInstances[].account、stderr
// 等字段里塞「隐私串」，测试查响应和日志里一个都不能出现。所有时间按可控时钟起点 QUOTA_START_MS 往前后推。

/** 可控时钟的起点（也是造数里各时间的基准）。 */
export const QUOTA_START_MS = Date.parse("2026-12-15T09:00:00.000Z");

const MIN = 60;
const HOUR = 3_600;
const DAY = 86_400;

/** 造数里要拿来对答案的时间（相对起点的秒数）。 */
export const OFFSETS = {
  proFiveHourReset: 2 * HOUR,
  proFetched: -10 * MIN,
  /** 工具报的抓取时间比后台的钟还新（钟差），「较旧者」应取本次执行完成时间。 */
  ultraFetched: HOUR,
  headerFetched: -MIN,
  rateLimitedLastGood: -2 * DAY,
  rateLimitedRetry: 15 * MIN,
  /** agy-swap 只报 usageAgeSeconds，不报 usageFetchedAt。 */
  agyAgeSeconds: 15 * MIN,
} as const;

export function msAt(offsetSeconds: number): number {
  return QUOTA_START_MS + offsetSeconds * 1_000;
}

/** 工具惯用的秒级 ISO 写法（`2026-12-15T09:00:00Z`）。 */
function isoAt(offsetSeconds: number): string {
  return new Date(msAt(offsetSeconds)).toISOString().replace(/\.\d{3}Z$/u, "Z");
}

/** 夹具故意塞进去的隐私串：响应全文与日志里一个都不能有。 */
export const LEAK = {
  email: "acct-leak@example.test",
  alias: "Leakalias Fixtureperson",
  organizationName: "orgname-leak@example.test's Organization",
  organizationUuid: "orguuid-leak-7f3e",
  cwd: "/Users/leakcwd-fixture/secret-project",
  instanceAccount: "inst-leak@example.test (Leakalias Fixtureperson)",
  stderr: "stderr-leak-marker stderr-leak@example.test Leakalias Fixtureperson",
} as const;

/** 拿来在文字里找的片段（每个隐私串里挑一段不会碰巧出现的）。 */
export const PRIVATE_TOKENS: readonly string[] = [
  "acct-leak",
  "Leakalias",
  "Fixtureperson",
  "orgname-leak",
  "orguuid-leak",
  "leakcwd-fixture",
  "secret-project",
  "inst-leak",
  "stderr-leak",
];

/** Zod 校验不过、JSON 不合法时的原始输入值片段。 */
export const RAW_INPUT_TOKENS: readonly string[] = ["zod-raw-leak", "zodmail-leak", "LEAKJSON", "badjson-leak"];

/** 不是 JSON 的 stdout：开头 8 个字就是隐私串（JSON.parse 的报错会带上开头一段原文）。 */
export const BAD_JSON_STDOUT = "LEAKJSON badjson-leak@example.test {\"schemaVersion\": 1, \"accounts\": [";

/** 是 JSON、像 cswap，但字段类型全不对，值里带隐私串（Zod 报错不许带出原始值）。 */
export const SCHEMA_INVALID_CSWAP_STDOUT = JSON.stringify({
  schemaVersion: 1,
  activeAccountNumber: "zod-raw-leak-active",
  accounts: [
    {
      number: "zod-raw-leak-number",
      email: "zodmail-leak@example.test",
      active: "zod-raw-leak-flag",
      usageStatus: "ok",
      usage: { fiveHour: { pct: "zod-raw-leak-pct", resetsAt: "zod-raw-leak-reset" }, sevenDay: "zod-raw-leak-window" },
    },
  ],
});

/**
 * 配置里的短名表（ADR 0026 那张按机器 id 的「短名 → 编号」表）。
 * claude_code 的 3 号故意不在 m1 表里，却在别的机器（m2）和别的程序（m1.agy）的表里各出现一次，且工具里有 alias。
 */
export const ACCOUNTS_TOML = [
  "[accounts.m1.claude_code]",
  'claude-main = "1"',
  'claude-ultra = "2"',
  "",
  "[accounts.m1.agy]",
  'agy-lead = "1"',
  'agy-worker = "2"',
  'agy-third-party = "3"',
  "",
  "[accounts.m1.codex]",
  'codex-solo = "1"',
  "",
  "[accounts.m2.claude_code]",
  'remote-box = "3"',
  "",
].join("\n");

function cswapPlan(label: string, tier: string, extra: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return { label, tier, ...extra, expired: false, fetchedAt: isoAt(-HOUR) };
}

function cswapWindow(pct: number, resetOffset: number): Record<string, unknown> {
  return { pct, resetsAt: isoAt(resetOffset), countdown: "1h 59m", clock: "Dec 15 11:00" };
}

function cswapIdentity(number: number, active: boolean): Record<string, unknown> {
  return {
    number,
    email: LEAK.email,
    organizationName: LEAK.organizationName,
    organizationUuid: LEAK.organizationUuid,
    isOrganization: true,
    active,
    alias: LEAK.alias,
  };
}

/** cswap：1 正常 Pro；2 非 header 来源、无 fiveHour 的 Ultra（带按模型单列的 scoped 周限）；3 header 来源缺 fiveHour；
 *  4 被限流（http-429，带两天前的 lastGoodUsage）；5 Free 号。 */
export function cswapFleetStdout(): string {
  const accounts = [
    {
      ...cswapIdentity(1, true),
      usageStatus: "ok",
      usage: { fiveHour: cswapWindow(35, OFFSETS.proFiveHourReset), sevenDay: { ...cswapWindow(60, 3 * DAY), expectedPct: 50, aheadOfPace: true } },
      loginExpiresAt: isoAt(30 * DAY),
      plan: cswapPlan("Pro", "default_claude_ai", { organizationType: "claude_pro" }),
      usageFetchedAt: isoAt(OFFSETS.proFetched),
      usageAgeSeconds: -OFFSETS.proFetched,
    },
    {
      ...cswapIdentity(2, false),
      usageStatus: "ok",
      usage: { sevenDay: cswapWindow(20, 4 * DAY), scoped: [{ ...cswapWindow(55, 4 * DAY), name: "Fable" }] },
      plan: cswapPlan("Ultra", "default_claude_max_20x", { planDisplayName: "Ultra" }),
      usageFetchedAt: isoAt(OFFSETS.ultraFetched),
    },
    {
      ...cswapIdentity(3, false),
      usageStatus: "ok",
      usage: { sevenDay: cswapWindow(70, 5 * DAY), source: "headers" },
      plan: cswapPlan("Max 5x", "default_claude_max_5x"),
      usageFetchedAt: isoAt(OFFSETS.headerFetched),
      usageAgeSeconds: -OFFSETS.headerFetched,
    },
    {
      ...cswapIdentity(4, false),
      usageStatus: "unavailable",
      usage: null,
      plan: cswapPlan("Pro", "default_claude_ai", { organizationType: "claude_pro" }),
      lastGoodUsage: { fiveHour: cswapWindow(97.3, -40 * HOUR), sevenDay: cswapWindow(88.6, DAY) },
      lastGoodFetchedAt: isoAt(OFFSETS.rateLimitedLastGood),
      lastGoodAgeSeconds: -OFFSETS.rateLimitedLastGood,
      usageError: "http-429",
      usageRetryAt: isoAt(OFFSETS.rateLimitedRetry),
    },
    { ...cswapIdentity(5, false), usageStatus: "unavailable", usage: null, plan: cswapPlan("Free", "default_claude_ai") },
  ];
  return JSON.stringify({ schemaVersion: 1, activeAccountNumber: 1, accounts }, null, 2);
}

/** agy-swap 的一个账号行（照 agy-swap 的 account_row：usedPct 是 0..100 的已用百分比）。 */
function agyAccount(number: number, usage: Readonly<Record<string, unknown>>, models: readonly string[]): Record<string, unknown> {
  return {
    number,
    email: LEAK.email,
    active: number === 1,
    usageStatus: "ok",
    usage,
    usageAgeSeconds: OFFSETS.agyAgeSeconds,
    alias: LEAK.alias,
    models,
  };
}

const agyBucket = (usedPct: number, resetOffset: number | null): Record<string, unknown> => ({
  usedPct,
  resetsAt: resetOffset === null ? null : isoAt(resetOffset),
});

/** agy-swap 里正在跑的实例：pid → 账号编号（3 号那个落在测试给的终端进程树里）。 */
export const AGY_INSTANCES = {
  inTree: { pid: 4_242_421, accountNumber: 3 },
  elsewhere: { pid: 4_242_422, accountNumber: 1 },
} as const;

/** agy-swap：1 正常号；2 周额度用满、没有 gemini-5h 的号；3 带 3p-5h / 3p-weekly 的全模型号；外加 runningInstances。 */
export function agyFleetStdout(): string {
  const accounts = [
    agyAccount(1, { "gemini-5h": agyBucket(12.5, 3 * HOUR), "gemini-weekly": agyBucket(40, 5 * DAY) }, ["gemini-3-pro"]),
    agyAccount(2, { "gemini-weekly": agyBucket(100, 2 * DAY) }, ["gemini-3-pro"]),
    agyAccount(
      3,
      {
        "gemini-5h": agyBucket(5, 4 * HOUR),
        "gemini-weekly": agyBucket(30, 6 * DAY),
        "3p-5h": agyBucket(0, null),
        "3p-weekly": agyBucket(100, 6 * DAY),
      },
      ["gemini-3-pro", "claude-sonnet-fixture", "gpt-fixture"],
    ),
  ];
  const runningInstances = [AGY_INSTANCES.inTree, AGY_INSTANCES.elsewhere].map((inst) => ({
    pid: inst.pid,
    mode: "cli",
    cwd: LEAK.cwd,
    accountNumber: inst.accountNumber,
    account: LEAK.instanceAccount,
    startedAt: isoAt(-HOUR),
  }));
  return JSON.stringify({ schemaVersion: 1, activeAccountNumber: 1, backend: "file", accounts, runningInstances }, null, 2);
}

/**
 * 公开标准格式（第一公民）。ADR 0027 定它是「内部统一结构的薄映射」：accounts[] 每项用契约里的
 * accountId / active / planLabel / fiveHour / sevenDay 字段，窗口明写 status。
 * 1 实测 + 不限（工具自己给的 shortName / alias 不能用）；2 查不到 + 未上报；3 缺 fiveHour（必须记 not_reported）。
 */
export function standardFleetStdout(): string {
  const accounts = [
    {
      accountId: "1",
      shortName: "tool-given-name",
      alias: LEAK.alias,
      email: LEAK.email,
      active: true,
      planLabel: "Plus",
      fiveHour: { status: "measured", usedPct: 42.5, resetsAt: isoAt(HOUR) },
      sevenDay: { status: "unlimited" },
    },
    {
      accountId: "2",
      active: false,
      fiveHour: { status: "unavailable", reason: "login_expired" },
      sevenDay: { status: "not_reported" },
    },
    { accountId: "3", active: false, sevenDay: { status: "measured", usedPct: 10, resetsAt: null } },
  ];
  return JSON.stringify({ orcaQuotaSchemaVersion: 1, accounts }, null, 2);
}
