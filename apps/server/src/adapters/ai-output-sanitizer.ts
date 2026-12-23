import { ORPCError } from "@orpc/server";
import {
  ANSI_CSI_PATTERN,
  FORMAT_CHAR_PATTERN,
  buildLosslessRules,
  mapFields,
  type SanitizerContext,
  type ScrubRule,
} from "./log-sanitizer.ts";

const HIDDEN_PATTERN = new RegExp(`${ANSI_CSI_PATTERN.source}|${FORMAT_CHAR_PATTERN.source}`, "gu");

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

/** 看不见的字（颜色码、连接符）和它在可见文字里的位置。 */
interface HiddenMark {
  readonly at: number;
  readonly text: string;
}

interface MarkedText {
  readonly visible: string;
  readonly marks: readonly HiddenMark[];
}

function splitHiddenMarks(raw: string): MarkedText {
  const marks: HiddenMark[] = [];
  let visible = "";
  let cursor = 0;
  for (const match of raw.matchAll(HIDDEN_PATTERN)) {
    visible += raw.slice(cursor, match.index);
    marks.push({ at: visible.length, text: match[0] });
    cursor = match.index + match[0].length;
  }
  return { visible: visible + raw.slice(cursor), marks };
}

function joinHiddenMarks({ visible, marks }: MarkedText): string {
  let out = "";
  let cursor = 0;
  for (const mark of marks) {
    out += visible.slice(cursor, mark.at) + mark.text;
    cursor = mark.at;
  }
  return out + visible.slice(cursor);
}

function countSharedPrefix(left: string, right: string): number {
  const limit = Math.min(left.length, right.length);
  let count = 0;
  while (count < limit && left[count] === right[count]) count += 1;
  return count;
}

/** 换掉命中的片段，并把看不见的字挪到新位置；落在片段里面的，排到替换文字后面。 */
function applyRule(input: MarkedText, rule: ScrubRule): MarkedText {
  const { visible, marks } = input;
  if (rule.onlyIf?.test(visible) === false) return input;
  const moved: HiddenMark[] = [];
  let out = "";
  let cursor = 0;
  const moveMarks = (until: number, place: (at: number) => number): void => {
    for (let mark = marks[moved.length]; mark !== undefined && mark.at <= until; mark = marks[moved.length]) {
      moved.push({ at: place(mark.at), text: mark.text });
    }
  };
  for (const match of visible.matchAll(rule.pattern)) {
    const replacement = rule.replace(match);
    if (replacement === match[0]) continue;
    // 开头没变的字（如 `Bearer `）不算片段，里面的颜色码留在原处。
    const keptHead = countSharedPrefix(match[0], replacement);
    const from = match.index + keptHead;
    const to = match.index + match[0].length;
    out += visible.slice(cursor, from);
    const shift = out.length - from;
    moveMarks(from, (at) => at + shift);
    out += replacement.slice(keptHead);
    const end = out.length;
    moveMarks(to, () => end);
    cursor = to;
  }
  if (cursor === 0) return input;
  const shift = out.length - cursor;
  moveMarks(visible.length, (at) => at + shift);
  return { visible: out + visible.slice(cursor), marks: moved };
}

/**
 * 按规则洗一段文字，除了换掉的片段一字不差。颜色码和连接符先拿开再找，洗完放回原处：
 * 留在里面的话，紧跟在颜色码后面的令牌、机器名会认不出来。
 */
function scrubLossless(raw: string, rules: readonly ScrubRule[]): string {
  return joinHiddenMarks(rules.reduce(applyRule, splitHiddenMarks(raw)));
}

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
