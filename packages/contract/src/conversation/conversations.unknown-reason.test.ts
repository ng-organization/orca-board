// 验收：对话、上下文用量、模型名「没查到」必须带固定的原因词（契约）。
// 新字段用 safeParse 判断；原因集合从契约的 JSON Schema 里取，不引用内部文件名。
import { expect, it } from "vitest";
import { z } from "zod";
import {
  ConversationTelemetrySchema, GetConversationOutputSchema, QUOTA_UNAVAILABLE_REASONS, QuotaUnavailableWindowSchema, SESSION_LOCATE_MISS_REASONS,
} from "../index.ts";

const OLD_CONVERSATION_REASONS = [
  "registration_in_other_dir", "registration_corrupt", "proc_start_mismatch", "missing_pid",
  "remote_script_failed", "remote_exec_timeout", "remote_lsof_failed", "transcript_missing",
] as const;
const CONVERSATION_REASONS = [
  ...OLD_CONVERSATION_REASONS, "registration_not_found", "session_lock_not_found", "agent_exited", "local_probe_failed",
] as const;
const CONTEXT_ONLY_REASONS = ["context_limit_unknown", "usage_record_not_found"] as const;
const QUOTA_REASONS = [
  "not_configured", "command_not_found", "not_logged_in", "login_expired", "rate_limited",
  "free_plan", "timeout", "parse_error", "command_failed", "no_data",
] as const;

const EMPTY_PAGE = {
  mode: "empty", agentId: "m1:t1", serverTime: "2026-12-23T01:00:00.000Z", conversationSeq: 0, hasPreviousSessions: false,
  sessionId: null, isCurrentSession: true, blocks: [], olderCursor: null, hasMoreOlder: false,
};
const CONVERSATION_PAGE = { ...EMPTY_PAGE, mode: "conversation", sessionId: "sess-a" };
const NO_USAGE = { modelId: null, modelShortName: null, modelFullName: null, effort: null, contextUsage: null };
const WITH_USAGE = { ...NO_USAGE, contextUsage: { usedTokens: 50_000, maxTokens: 200_000, usedPct: 25 } };

const pageOk = (page: unknown): boolean => GetConversationOutputSchema.safeParse(page).success;
const telemetryOk = (telemetry: unknown): boolean => ConversationTelemetrySchema.safeParse(telemetry).success;
const notFound = (extra: object): object => ({ ...EMPTY_PAGE, emptyReason: "session_not_found", ...extra });

const JsonNodeSchema = z.record(z.string(), z.unknown());

function childrenOf(node: unknown): readonly (readonly [string, unknown])[] {
  if (Array.isArray(node)) return node.map((item: unknown) => ["", item] as const);
  const parsed = JsonNodeSchema.safeParse(node);
  return parsed.success ? Object.entries(parsed.data) : [];
}

/** 名字叫 field 的字段，不管嵌在哪一层。 */
function findField(node: unknown, field: string): readonly unknown[] {
  return childrenOf(node).flatMap(([key, value]) => (key === field ? [value] : findField(value, field)));
}

function wordsIn(node: unknown): readonly string[] {
  return childrenOf(node).flatMap(([key, value]) => (
    key === "enum" || key === "const" ? [value].flat().filter((word) => typeof word === "string") : wordsIn(value)
  ));
}

/** 契约里这个字段允许的所有词。 */
function wordsAllowedAt(schema: z.ZodType, path: readonly string[]): readonly string[] {
  const json: unknown = z.toJSONSchema(schema, { io: "output", unrepresentable: "any" });
  const nodes = path.reduce<readonly unknown[]>((found, field) => found.flatMap((node) => findField(node, field)), [json]);
  return [...new Set(nodes.flatMap(wordsIn))].sort();
}

const sorted = (words: readonly string[]): readonly string[] => [...words].sort();

it("[契约] session_not_found 不带 unknownReason 解析失败", () => {
  expect(pageOk(notFound({}))).toBe(false);
});

it.each(CONVERSATION_REASONS)("[契约] session_not_found 带 unknownReason=%s 能解析", (reason) => {
  expect(pageOk(notFound({ unknownReason: reason }))).toBe(true);
});

it("[契约] unknownReason 只跟 session_not_found 走：no_messages 和不写 emptyReason 的都不许带", () => {
  const reason = { unknownReason: "missing_pid" };
  expect(pageOk(notFound(reason))).toBe(true);
  expect(pageOk({ ...EMPTY_PAGE, emptyReason: "no_messages", ...reason })).toBe(false);
  expect(pageOk({ ...EMPTY_PAGE, ...reason })).toBe(false);
});

it("[照旧] no_messages 与不写 emptyReason 的空对话照样能解析", () => {
  expect(pageOk({ ...EMPTY_PAGE, emptyReason: "no_messages" })).toBe(true);
  expect(pageOk(EMPTY_PAGE)).toBe(true);
  expect(wordsAllowedAt(GetConversationOutputSchema, ["emptyReason"])).toEqual(["no_messages", "session_not_found"]);
});

it("[契约] possiblyOutdated 必带 reason；整个字段可以没有", () => {
  expect(pageOk(CONVERSATION_PAGE)).toBe(true);
  expect(pageOk({ ...CONVERSATION_PAGE, possiblyOutdated: { reason: "local_probe_failed" } })).toBe(true);
  expect(pageOk({ ...CONVERSATION_PAGE, possiblyOutdated: {} })).toBe(false);
  expect(pageOk({ ...CONVERSATION_PAGE, possiblyOutdated: { reason: "list_processes_killed_SIGTERM" } })).toBe(false);
});

it("[契约] contextUsageMissing 是 unknown 必带 reason；not_reported、no_reply_yet 不带", () => {
  const withMissing = (missing: unknown): boolean => telemetryOk({ ...NO_USAGE, contextUsageMissing: missing });
  expect(withMissing({ status: "unknown", reason: "context_limit_unknown" })).toBe(true);
  expect(withMissing({ status: "not_reported" })).toBe(true);
  expect(withMissing({ status: "no_reply_yet" })).toBe(true);
  expect(withMissing({ status: "unknown" })).toBe(false);
  expect(withMissing({ status: "not_reported", reason: "missing_pid" })).toBe(false);
});

it("[契约] 有用量时不许带 contextUsageMissing", () => {
  expect(telemetryOk({ ...NO_USAGE, contextUsageMissing: { status: "not_reported" } })).toBe(true);
  expect(telemetryOk({ ...WITH_USAGE, contextUsageMissing: { status: "not_reported" } })).toBe(false);
});

it("[照旧] 没带新字段的用量数据仍能解析", () => {
  expect(telemetryOk(NO_USAGE)).toBe(true);
  expect(telemetryOk(WITH_USAGE)).toBe(true);
});

it("[契约] 四个字段各自只收自己的那一小套词，不多不少", () => {
  const page = GetConversationOutputSchema;
  expect(wordsAllowedAt(page, ["unknownReason"])).toEqual(sorted(CONVERSATION_REASONS));
  expect(wordsAllowedAt(page, ["possiblyOutdated", "reason"])).toEqual(sorted(CONVERSATION_REASONS));
  expect(wordsAllowedAt(ConversationTelemetrySchema, ["modelUnknownReason"])).toEqual(sorted(CONVERSATION_REASONS));
  expect(wordsAllowedAt(ConversationTelemetrySchema, ["contextUsageMissing", "reason"])).toEqual(sorted([...CONVERSATION_REASONS, ...CONTEXT_ONLY_REASONS]));
});

it.each([...QUOTA_REASONS, ...CONTEXT_ONLY_REASONS])("[契约] 对话和模型名不收别处的词 %s", (word) => {
  expect(pageOk(notFound({ unknownReason: "transcript_missing" }))).toBe(true);
  expect(pageOk(notFound({ unknownReason: word }))).toBe(false);
  expect(telemetryOk({ ...NO_USAGE, modelUnknownReason: "transcript_missing" })).toBe(true);
  expect(telemetryOk({ ...NO_USAGE, modelUnknownReason: word })).toBe(false);
});

it.each(QUOTA_REASONS)("[契约] 上下文用量不收额度的词 %s", (word) => {
  const withReason = (reason: string): boolean => telemetryOk({ ...NO_USAGE, contextUsageMissing: { status: "unknown", reason } });
  expect(withReason("usage_record_not_found")).toBe(true);
  expect(withReason(word)).toBe(false);
});

it("[照旧] 额度的 10 个词不变，也不收对话、上下文用量的词", () => {
  const quotaOk = (reason: string): boolean => QuotaUnavailableWindowSchema.safeParse({ status: "unavailable", reason }).success;
  expect(sorted(QUOTA_UNAVAILABLE_REASONS)).toEqual(sorted(QUOTA_REASONS));
  expect(QUOTA_REASONS.filter((word) => !quotaOk(word))).toEqual([]);
  expect([...CONVERSATION_REASONS, ...CONTEXT_ONLY_REASONS].filter(quotaOk)).toEqual([]);
});

it("[照旧] 原有 8 个找会话的原因词和导出名都还在", () => {
  expect(SESSION_LOCATE_MISS_REASONS).toEqual(expect.arrayContaining([...OLD_CONVERSATION_REASONS]));
});
