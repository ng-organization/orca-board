import { ORPCError } from "@orpc/server";
import { mapFields } from "./log-sanitizer.ts";
import {
  buildLosslessRules,
  scrubLossless,
  type SanitizerContext,
  type ScrubRule,
} from "./lossless-scrub.ts";

/** 只装编号的字段：设备名碰巧跟编号同字时，换了会让 AI 拿着错的编号去调接口。 */
const ID_FIELD_NAMES: ReadonlySet<string> = new Set([
  "terminalId",
  "machineCode",
  "queueEntryId",
  "role",
  "model",
  "selectedMachineCode",
  "targetMachineCodes",
  "requiredMachineCode",
  "rootRoleId",
]);

/** 只换 BEGIN 到 END 那段；输出被截断、没有 END 的，洗到末尾。 */
const PRIVATE_KEY_RULE: ScrubRule = {
  pattern:
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/gu,
  replace: () => "[redacted-private-key]",
};

interface OutputRules {
  readonly text: readonly ScrubRule[];
  /** 字段名和编号字段用：机器名不换。 */
  readonly id: readonly ScrubRule[];
}

function buildOutputRules(context: SanitizerContext): OutputRules {
  return {
    text: [PRIVATE_KEY_RULE, ...buildLosslessRules(context)],
    id: [PRIVATE_KEY_RULE, ...buildLosslessRules(context, { keepMachineNames: true })],
  };
}

function hasToJson(value: object): value is { toJSON: () => unknown } {
  return "toJSON" in value && typeof value.toJSON === "function";
}

function sanitizeNode(value: unknown, rules: OutputRules, isId: boolean): unknown {
  if (typeof value === "string") return scrubLossless(value, isId ? rules.id : rules.text);
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) return value.map((item: unknown) => sanitizeNode(item, rules, isId));
  // 日期、网址这类对象，按它们发成 JSON 的样子洗。
  if (hasToJson(value)) return sanitizeNode(value.toJSON(), rules, isId);
  return mapFields(
    value,
    (name) => scrubLossless(name, rules.id),
    (name, item) => sanitizeNode(item, rules, ID_FIELD_NAMES.has(name)),
  );
}

/**
 * 洗掉给 AI 看的返回里的敏感片段（ADR 0032 第 3.7 节）。除了换掉的片段一字不差，
 * 不限层数和长度；返回新的一份，传进来的不动。只收能发成 JSON 的数据。
 */
export function sanitizeAiOutput(value: unknown, context: SanitizerContext): unknown {
  return sanitizeNode(value, buildOutputRules(context), false);
}

/** 洗掉报错的 message 和 data。原来的 cause 里可能有没洗过的内容，不带过去。 */
export function sanitizeAiOutputError(
  error: ORPCError<string, unknown>,
  context: SanitizerContext,
): ORPCError<string, unknown> {
  const rules = buildOutputRules(context);
  return new ORPCError(error.code, {
    defined: error.defined,
    status: error.status,
    message: scrubLossless(error.message, rules.text),
    data: sanitizeNode(error.data, rules, false),
  });
}
