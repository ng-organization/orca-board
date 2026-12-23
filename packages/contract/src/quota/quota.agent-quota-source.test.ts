// 验收测试：#974（#972 对话额度 1/4）第 3 条——账号额度接口新增来源 source 与过期时刻 staleAt，契约与接口清洗一致。
// 只看导出接口的外部行为：GetAgentQuotaOutputSchema 收不收、scrubEmailFromAgentQuotaOutput 清完留下什么、openapi.json 里有没有新字段。
// 清洗函数经包入口命名空间按名字调用，带新字段的入参在工人动手前也能过类型检查。造数里的邮箱、家目录都是假隐私串。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as contractNamespace from "../index.ts";
import { GetAgentQuotaOutputSchema, parseJson } from "../index.ts";

const OPENAPI_FILE = resolve(import.meta.dirname, "../../../../docs/reference/openapi.json");
const AGENT_QUOTA_PATH = "/quota/agents/{agentId}";
const STALE_AT = "2026-12-20T10:15:00.000Z";
const LEAK_EMAIL = "quota.tester@example.test";

const POOL_RESPONSE: Readonly<Record<string, unknown>> = {
  agentId: "m1:agent-974",
  provider: "claude_code",
  status: "matched",
  unavailableReason: null,
  accountId: "1",
  slotNumber: 1,
  shortName: "claude-main",
  poolKey: null,
  fiveHour: { status: "measured", usedPct: 23.5, resetsAt: "2026-12-20T15:00:00Z" },
  sevenDay: { status: "not_reported" },
  hasHighUsage: false,
  dataUpdatedAt: "2026-12-20T10:00:00Z",
  stale: false,
  fetchedAt: "2026-12-20T10:00:05Z",
};

const SELF_REPORTED_RESPONSE: Readonly<Record<string, unknown>> = {
  ...POOL_RESPONSE,
  accountId: null,
  slotNumber: null,
  shortName: null,
  source: "session_self_reported",
  staleAt: STALE_AT,
};

function accepts(value: unknown): boolean {
  return GetAgentQuotaOutputSchema.safeParse(value).success;
}

interface ScrubView {
  readonly output: Readonly<Record<string, unknown>>;
  readonly scrubbed: unknown;
}

function scrub(input: Readonly<Record<string, unknown>>): ScrubView {
  const fn: unknown = Reflect.get(contractNamespace, "scrubEmailFromAgentQuotaOutput");
  if (typeof fn !== "function") throw new Error("scrubEmailFromAgentQuotaOutput is not exported from @orca-board/contract");
  const result: unknown = Reflect.apply(fn, undefined, [input]);
  const output: unknown = typeof result === "object" && result !== null ? Reflect.get(result, "output") : undefined;
  return {
    output: typeof output === "object" && output !== null ? { ...output } : {},
    scrubbed: typeof result === "object" && result !== null ? Reflect.get(result, "scrubbed") : undefined,
  };
}

describe("#974 验收 3① GetAgentQuotaOutputSchema 接受带或不带 source/staleAt 的合法响应", () => {
  it("#974 验收 3① 来源枚举只有 account_pool 与 session_self_reported", () => {
    expect(Reflect.get(contractNamespace, "AGENT_QUOTA_SOURCES")).toEqual(["account_pool", "session_self_reported"]);
  });

  it("#974 验收 3① 不带这两个可选字段的旧响应照收", () => {
    expect(accepts(POOL_RESPONSE)).toBe(true);
  });

  it.each([
    { label: "账号池来源", response: { ...POOL_RESPONSE, source: "account_pool", staleAt: null } },
    { label: "对话自报来源带过期时刻", response: SELF_REPORTED_RESPONSE },
    { label: "来源与过期时刻都为 null", response: { ...POOL_RESPONSE, status: "unavailable", unavailableReason: "account_not_identified", accountId: null, slotNumber: null, shortName: null, fiveHour: null, sevenDay: null, source: null, staleAt: null } },
    { label: "只带 source", response: { ...POOL_RESPONSE, source: "account_pool" } },
    { label: "只带 staleAt", response: { ...POOL_RESPONSE, staleAt: null } },
  ])("#974 验收 3① 接受：$label", ({ response }) => {
    expect(accepts(response)).toBe(true);
  });

  it.each([
    { label: "非法来源枚举", response: { ...POOL_RESPONSE, source: "guessed_global_active" } },
    { label: "来源写成空串", response: { ...POOL_RESPONSE, source: "" } },
    { label: "多余未知字段", response: { ...SELF_REPORTED_RESPONSE, sessionId: "0195c8b4-7d1e-7a2b-9c3d-4e5f60718293" } },
  ])("#974 验收 3① 拒绝：$label", ({ response }) => {
    expect(accepts(response)).toBe(false);
  });
});

describe("#974 验收 3② scrubEmailFromAgentQuotaOutput 保留 source/staleAt，拦截任意字段里的邮箱与家目录路径", () => {
  it.each([
    { label: "对话自报来源", input: SELF_REPORTED_RESPONSE },
    { label: "账号池来源", input: { ...POOL_RESPONSE, source: "account_pool", staleAt: null } },
  ])("#974 验收 3② 保留不丢：$label", ({ input }) => {
    const { output, scrubbed } = scrub(input);
    expect({ source: output["source"], staleAt: output["staleAt"], scrubbed }).toEqual({
      source: input["source"],
      staleAt: input["staleAt"],
      scrubbed: false,
    });
  });

  it.each([
    { label: "shortName 里的邮箱", patch: { shortName: `main ${LEAK_EMAIL}` }, leaked: LEAK_EMAIL },
    { label: "shortName 里的 macOS 家目录", patch: { shortName: "/Users/alice/claude" }, leaked: "/Users/alice" },
    { label: "poolKey 里的 Linux 家目录", patch: { poolKey: "pool /home/bob/work" }, leaked: "/home/bob" },
    { label: "dataUpdatedAt 里的家目录", patch: { dataUpdatedAt: "/Users/alice/stamp" }, leaked: "/Users/alice" },
    { label: "staleAt 里的家目录", patch: { staleAt: "/home/bob/.claude/settings.json" }, leaked: "/home/bob" },
    { label: "窗口里注入的未知属性带家目录", patch: { fiveHour: { status: "measured", usedPct: 10, resetsAt: null, cwd: "/Users/alice/demo" } }, leaked: "/Users/alice" },
    { label: "顶层注入的未知属性带家目录", patch: { debugCwd: "/Users/alice/demo" }, leaked: "/Users/alice" },
    { label: "顶层注入的未知属性带 Windows 家目录", patch: { debugCwd: "C:\\Users\\carol\\repo" }, leaked: "carol" },
    { label: "嵌套未知属性带家目录", patch: { extra: { nested: ["/home/bob/notes.md"] } }, leaked: "/home/bob" },
    { label: "嵌套未知属性带邮箱", patch: { extra: { owner: LEAK_EMAIL } }, leaked: LEAK_EMAIL },
  ])("#974 验收 3② 拦截：$label", ({ patch, leaked }) => {
    const { output, scrubbed } = scrub({ ...SELF_REPORTED_RESPONSE, ...patch });
    expect({ scrubbed, leakedInOutput: JSON.stringify(output).includes(leaked) }).toEqual({ scrubbed: true, leakedInOutput: false });
  });
});

const JsonObjectSchema = z.record(z.string(), z.unknown());

function objectAt(value: unknown, ...keys: readonly string[]): Record<string, unknown> {
  let current: unknown = value;
  for (const key of keys) {
    current = typeof current === "object" && current !== null ? Reflect.get(current, key) : undefined;
  }
  return JsonObjectSchema.parse(current ?? {});
}

/** 取 GET /quota/agents/{agentId} 的 200 响应结构；若改成 $ref 引用组件，顺着引用找。 */
function agentQuotaResponseSchema(): Record<string, unknown> {
  const doc = parseJson(readFileSync(OPENAPI_FILE, "utf8"), JsonObjectSchema);
  const schema = objectAt(doc, "paths", AGENT_QUOTA_PATH, "get", "responses", "200", "content", "application/json", "schema");
  const ref = schema["$ref"];
  return typeof ref === "string" ? objectAt(doc, ...ref.replace(/^#\//u, "").split("/")) : schema;
}

describe("#974 验收 3③ openapi.json 已同步新字段", () => {
  it("#974 验收 3③ 账号额度响应带 source（两种来源）与 staleAt", () => {
    const properties = objectAt(agentQuotaResponseSchema(), "properties");
    const sourceText = JSON.stringify(properties["source"] ?? null);
    expect({
      hasSource: properties["source"] !== undefined,
      sourceMentionsBoth: sourceText.includes('"account_pool"') && sourceText.includes('"session_self_reported"'),
      hasStaleAt: properties["staleAt"] !== undefined,
    }).toEqual({ hasSource: true, sourceMentionsBoth: true, hasStaleAt: true });
  });
});
