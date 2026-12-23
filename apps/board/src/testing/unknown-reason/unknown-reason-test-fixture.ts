// 「没查到」页面测试共用：从契约里取每个字段允许的原因词，并上单子写定的词（契约还没加字段时也不会变成空表）。
import { ConversationTelemetrySchema, GetConversationOutputSchema } from "@orca-board/contract";
import { z } from "zod";

const WRITTEN_CONVERSATION_REASONS = [
  "registration_in_other_dir", "registration_corrupt", "proc_start_mismatch", "missing_pid", "remote_script_failed", "remote_exec_timeout",
  "remote_lsof_failed", "transcript_missing", "registration_not_found", "session_lock_not_found", "agent_exited", "local_probe_failed",
];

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
  return childrenOf(node).flatMap(([key, value]) => {
    if (key === "enum" || key === "const") return [value].flat().filter((word) => typeof word === "string");
    return wordsIn(value);
  });
}

function reasonsOf(schema: z.ZodType, path: readonly string[], written: readonly string[]): readonly string[] {
  const json: unknown = z.toJSONSchema(schema, { io: "output", unrepresentable: "any" });
  const nodes = path.reduce<readonly unknown[]>((found, field) => found.flatMap((node) => findField(node, field)), [json]);
  return [...new Set([...written, ...nodes.flatMap(wordsIn)])];
}

export const NOT_FOUND_REASONS = reasonsOf(GetConversationOutputSchema, ["unknownReason"], WRITTEN_CONVERSATION_REASONS);
export const OUTDATED_REASONS = reasonsOf(GetConversationOutputSchema, ["possiblyOutdated", "reason"], WRITTEN_CONVERSATION_REASONS);
export const MODEL_REASONS = reasonsOf(ConversationTelemetrySchema, ["modelUnknownReason"], WRITTEN_CONVERSATION_REASONS);
export const CONTEXT_REASONS = reasonsOf(
  ConversationTelemetrySchema, ["contextUsageMissing", "reason"],
  [...WRITTEN_CONVERSATION_REASONS, "context_limit_unknown", "usage_record_not_found"],
);

export const LOCALES = ["zh-CN", "en"] as const;

/** 每个原因、每种语言一格。 */
export function inBothLocales(reasons: readonly string[]): readonly { readonly reason: string; readonly locale: (typeof LOCALES)[number] }[] {
  return reasons.flatMap((reason) => LOCALES.map((locale) => ({ reason, locale })));
}

/** 不该给人看的东西：内部的词、路径、邮箱、命令原文。 */
export const INTERNAL_TEXT_RE = /[a-z]+_[a-z_]+|(?:^|[\s("“（「])[~/][\w.]|\w@\w|\blsof\b|\bpython3?\b|\bps\b|\bSIG[A-Z]+\b|\.jsonl?\b/u;
