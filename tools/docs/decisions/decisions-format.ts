import { createHash } from "node:crypto";
import {
  TAGGED_ENTRY_MIN_NUMBER,
  parseAnnotationRef,
  parseDecisionsDocument,
  type ParsedDocument,
  type ParsedEntry,
} from "./decisions-parser.ts";

export interface DecisionViolation {
  readonly entry: number | null;
  readonly line: number | null;
  readonly rule: 1 | 2 | 3 | 4 | 5;
  readonly message: string;
  readonly fix: string;
}

export interface CheckDecisionsInput {
  readonly base: string | null;
  readonly head: string;
}

interface Rule4Context {
  readonly baseByNum: ReadonlyMap<number, ParsedEntry>;
  readonly headByNum: ReadonlyMap<number, ParsedEntry>;
  readonly newSupersedesByNum: ReadonlyMap<number, ReadonlySet<number>>;
  readonly violations: DecisionViolation[];
}

const MAX_BODY_PERIODS = 2;
const MAX_BODY_CHARS = 250;

// 旧条目不能改的唯一例外：这几条可以改成这一份定好的正文（开头改写标注以外部分的 sha256），别的写法照拦。
const REWORDED_DIGESTS: ReadonlyMap<number, string> = new Map([
  [60, "fa25902f64f3d3274c82dc4b73d7a1c19d44e9e9b4690552b138be7eface9def"],
  [61, "ffba91a723743d7c1f8ae70669834f3d55a89144bf5d8c848d4f72b6d601cb36"],
  [64, "d6282a7e58e3dca1d63f454eae4b324719c22aa8003ad0121885e63f4f1c829f"],
]);

function isAllowedContent(baseEntry: ParsedEntry, headEntry: ParsedEntry): boolean {
  const content = headEntry.contentWithoutAnnotation;
  if (content === baseEntry.contentWithoutAnnotation) return true;
  return REWORDED_DIGESTS.get(headEntry.number) === createHash("sha256").update(content, "utf8").digest("hex");
}

function addViolation(
  violations: DecisionViolation[],
  entry: number | null,
  line: number | null,
  rule: DecisionViolation["rule"],
  message: string,
  fix: string,
): void {
  violations.push({ entry, line, rule, message, fix });
}

function pushIssue(
  violations: DecisionViolation[],
  entry: ParsedEntry,
  rule: DecisionViolation["rule"],
  issue: readonly [string, string] | null,
): void {
  if (issue !== null) addViolation(violations, entry.number, entry.line, rule, issue[0], issue[1]);
}

function previewLine(raw: string): string {
  const chars = Array.from(raw);
  return chars.length <= 48 ? raw : `${chars.slice(0, 48).join("")}…`;
}

function mapFirstByNumber(entries: readonly ParsedEntry[]): ReadonlyMap<number, ParsedEntry> {
  const map = new Map<number, ParsedEntry>();
  for (const entry of entries) {
    if (!map.has(entry.number)) map.set(entry.number, entry);
  }
  return map;
}

function checkNumbering(entries: readonly ParsedEntry[], violations: DecisionViolation[]): void {
  const seen = new Set<number>();
  let expected = 1;
  for (const entry of entries) {
    if (entry.rawNumber !== String(entry.number)) {
      addViolation(
        violations, entry.number, entry.line, 1,
        `编号「${entry.rawNumber}」带有多余前导零`,
        `把行首编号改为「${String(entry.number)}. 」`,
      );
    }
    if (seen.has(entry.number)) {
      addViolation(
        violations, entry.number, entry.line, 1,
        `编号重复（第 ${String(entry.number)} 条已出现过）`,
        `把本行编号改为从 1 起连续递增的唯一编号（下一可用编号为 ${String(expected)}）`,
      );
    } else if (entry.number !== expected) {
      addViolation(
        violations, entry.number, entry.line, 1,
        `编号不连续（期望第 ${String(expected)} 条，实际为第 ${String(entry.number)} 条）`,
        `补齐缺失编号或将本条编号调整为 ${String(expected)}，保持从 1 起连续递增且新条接在末尾`,
      );
      if (entry.number > expected) expected = entry.number + 1;
    } else {
      expected = entry.number + 1;
    }
    seen.add(entry.number);
  }
}

function checkRule1(headDoc: ParsedDocument, violations: DecisionViolation[]): void {
  for (const lineNum of headDoc.strayLines) {
    addViolation(
      violations, null, lineNum, 1,
      "条目区出现非条目行（不能夹杂说明文字，也不能把一条决定拆成多行）",
      `把第 ${String(lineNum)} 行并回对应条目末尾（一行一条），或把非条目说明移到第 1 条之前`,
    );
  }
  checkNumbering(headDoc.entries, violations);
  for (const entry of headDoc.entries) {
    if (entry.number >= TAGGED_ENTRY_MIN_NUMBER && entry.tagError !== null) {
      addViolation(
        violations, entry.number, entry.line, 1,
        entry.tagError,
        `按模板「${String(entry.number)}. YYYY-MM-DD［交办人打字｜不取代］：正文」补齐或修正标签（来源只允许「交办人打字」或「同意推荐」，取代关系只允许「不取代」或「取代第 M 条」/「取代第 M、K 条」）`,
      );
    }
  }
}

function checkRule2(headDoc: ParsedDocument, violations: DecisionViolation[]): void {
  for (const entry of headDoc.entries) {
    if (entry.number < TAGGED_ENTRY_MIN_NUMBER || entry.tag === null) continue;
    const chars = Array.from(entry.tag.body);
    const charCount = chars.length;
    const periodCount = chars.filter((ch) => ch === "。").length;
    if (periodCount > MAX_BODY_PERIODS || charCount > MAX_BODY_CHARS) {
      addViolation(
        violations, entry.number, entry.line, 2,
        `正文超出限制（当前 ${String(periodCount)} 个句号、${String(charCount)} 字，上限 ${String(MAX_BODY_PERIODS)} 个句号、${String(MAX_BODY_CHARS)} 字）`,
        `精简正文至不超过 ${String(MAX_BODY_PERIODS)} 个句号且不超过 ${String(MAX_BODY_CHARS)} 字（当前 ${String(periodCount)} 个句号、${String(charCount)} 字）`,
      );
    }
  }
}

function addedSegmentIssue(baseEntry: ParsedEntry, segment: string, ctx: Rule4Context): readonly [string, string] | null {
  const preview = previewLine(baseEntry.raw);
  const entryNum = String(baseEntry.number);
  const refNum = parseAnnotationRef(segment, "strict");
  if (refNum === null) {
    return [
      `新加的改写标注段「${segment}」不合规（新段只能是「已被第 K 条改写」或「「…」已被第 K 条改写」，前面不能夹别的条号或未加引号的说明）`,
      `把新加的标注段改为「已被第 K 条改写」或「「…」已被第 K 条改写」（K 须为本次新增且标明取代第 ${entryNum} 条的条目），或恢复成基准上的原文（${preview}）`,
    ];
  }
  const ref = String(refNum);
  if (ctx.baseByNum.has(refNum)) {
    return [`新加标注引用的第 ${ref} 条在基准中已存在，不能借已有条目给旧条补加或追加标注`, `恢复成基准上的原文（${preview}）；只允许本次新增且标明取代第 ${entryNum} 条的条目追加标注`];
  }
  if (!ctx.headByNum.has(refNum)) {
    return [`新加标注引用的第 ${ref} 条不存在`, `恢复成基准上的原文（${preview}），或先在文末新增第 ${ref} 条并写明取代第 ${entryNum} 条`];
  }
  if (!(ctx.newSupersedesByNum.get(refNum)?.has(baseEntry.number) ?? false)) {
    return [`新加标注引用了第 ${ref} 条，但第 ${ref} 条的标签未写明取代第 ${entryNum} 条`, `在第 ${ref} 条的标签中写明「取代第 ${entryNum} 条」，或恢复成基准上的原文（${preview}）`];
  }
  return null;
}

function extractAddedSegments(
  baseEntry: ParsedEntry,
  headEntry: ParsedEntry,
  violations: DecisionViolation[],
): readonly string[] | null {
  const preview = previewLine(baseEntry.raw);
  if (headEntry.annotationRaw === null) {
    addViolation(
      violations, baseEntry.number, headEntry.line, 4,
      "原有改写标注被删除",
      `恢复成基准上的原文（${preview}），不得删改原有标注`,
    );
    return null;
  }
  if (baseEntry.annotationRaw === null) return headEntry.annotationSegments;
  if (headEntry.annotationRaw.startsWith(`${baseEntry.annotationRaw}；`)) {
    return headEntry.annotationRaw.slice(baseEntry.annotationRaw.length + 1).split("；");
  }
  addViolation(
    violations, baseEntry.number, headEntry.line, 4,
    "原有改写标注被改动或删减（原有的段必须一字不动，只允许在末尾用「；」追加新段）",
    `恢复成基准上的原文（${preview}）；如需追加新标注，请在原有括号末尾加上「；已被第 K 条改写」`,
  );
  return null;
}

function checkBaseEntryImmutability(baseEntry: ParsedEntry, ctx: Rule4Context): void {
  const preview = previewLine(baseEntry.raw);
  const headEntry = ctx.headByNum.get(baseEntry.number);
  if (headEntry === undefined) {
    addViolation(
      ctx.violations, baseEntry.number, null, 4,
      `基准中已有的第 ${String(baseEntry.number)} 条被删除`,
      `恢复成基准上的原文（${preview}）；若需推翻旧决定，请保留原条并在文末新增条目写明取代关系`,
    );
    return;
  }
  if (headEntry.raw === baseEntry.raw) return;
  if (headEntry.rawNumber !== baseEntry.rawNumber || !isAllowedContent(baseEntry, headEntry)) {
    addViolation(
      ctx.violations, baseEntry.number, headEntry.line, 4,
      "已有条目内容被修改（旧条目除在开头追加合法改写标注外，正文一字不能改）",
      `恢复成基准上的原文（${preview}）；若被本次新条目取代，只能在编号后追加「（已被第 K 条改写）」标注`,
    );
    return;
  }
  // 按例外改了正文、标注原样的，没有新标注段要核。
  if (headEntry.annotationRaw === baseEntry.annotationRaw) return;
  const addedSegments = extractAddedSegments(baseEntry, headEntry, ctx.violations);
  if (addedSegments === null) return;
  for (const segment of addedSegments) {
    pushIssue(ctx.violations, headEntry, 4, addedSegmentIssue(baseEntry, segment, ctx));
  }
}

function checkRule4(
  baseDoc: ParsedDocument,
  headDoc: ParsedDocument,
  violations: DecisionViolation[],
): void {
  const baseByNum = mapFirstByNumber(baseDoc.entries);
  const headByNum = mapFirstByNumber(headDoc.entries);
  const newSupersedesByNum = new Map<number, ReadonlySet<number>>();
  for (const entry of headDoc.entries) {
    if (!baseByNum.has(entry.number) && entry.tag !== null) {
      newSupersedesByNum.set(entry.number, new Set(entry.tag.supersedes));
    }
  }
  const ctx: Rule4Context = { baseByNum, headByNum, newSupersedesByNum, violations };
  for (const baseEntry of baseDoc.entries) {
    checkBaseEntryImmutability(baseEntry, ctx);
  }
}

function forwardSupersedesIssue(entry: ParsedEntry, targetNum: number, target: ParsedEntry | undefined): readonly [string, string] | null {
  const entryNum = String(entry.number);
  const targetStr = String(targetNum);
  if (target === undefined) {
    return [`标签写了取代第 ${targetStr} 条，但清单中不存在第 ${targetStr} 条`, "核对并修正取代的目标编号，或把取代关系改为「不取代」"];
  }
  if (targetNum >= entry.number) {
    return [`只能取代编号小于本条的旧条目（当前写了取代第 ${targetStr} 条，不小于第 ${entryNum} 条）`, `把取代目标改为小于 ${entryNum} 的已有条目编号，或改为「不取代」`];
  }
  const requiredEnding = `已被第 ${entryNum} 条改写`;
  if (!target.annotationSegments.some((seg) => seg.endsWith(requiredEnding))) {
    return [`标签写了取代第 ${targetStr} 条，但第 ${targetStr} 条开头缺少以「${requiredEnding}」结尾的标注`, `在第 ${targetStr} 条编号后加上「（${requiredEnding}）」（已有标注则在括号末尾追加「；${requiredEnding}」）`];
  }
  return null;
}

function reverseAnnotationIssue(entry: ParsedEntry, segment: string, headByNum: ReadonlyMap<number, ParsedEntry>): readonly [string, string] | null {
  const entryNum = String(entry.number);
  const isTaggedEra = entry.number >= TAGGED_ENTRY_MIN_NUMBER;
  const refNum = parseAnnotationRef(segment, isTaggedEra ? "strict" : "loose");
  if (refNum === null) {
    return isTaggedEra
      ? [`开头改写标注段「${segment}」不合规（只能是「已被第 K 条改写」或「「…」已被第 K 条改写」）`, `把第 ${entryNum} 条的该标注段改为「已被第 K 条改写」或「「…」已被第 K 条改写」，或删除这段标注`]
      : null;
  }
  if (!isTaggedEra && refNum < TAGGED_ENTRY_MIN_NUMBER) return null;
  const ref = String(refNum);
  const target = headByNum.get(refNum);
  if (target === undefined) {
    return [`开头标注写了「${segment}」，但清单中不存在第 ${ref} 条`, `删除第 ${entryNum} 条开头的这段无对应标注，或新增第 ${ref} 条并在其标签写明「取代第 ${entryNum} 条」`];
  }
  if (refNum <= entry.number) {
    return [`开头标注写了「${segment}」，但第 ${ref} 条编号不大于第 ${entryNum} 条，不能取代本条`, `删除第 ${entryNum} 条开头的这段标注；只有编号大于 ${entryNum} 的新条目才能取代本条`];
  }
  if (!(target.tag?.supersedes.includes(entry.number) ?? false)) {
    return [`开头标注写了「${segment}」，但第 ${ref} 条的标签未写明取代第 ${entryNum} 条`, `删除第 ${entryNum} 条开头的这段无对应标注，或在第 ${ref} 条的标签中写明「取代第 ${entryNum} 条」`];
  }
  return null;
}

function checkRule5(headDoc: ParsedDocument, violations: DecisionViolation[]): void {
  const headByNum = mapFirstByNumber(headDoc.entries);
  for (const entry of headDoc.entries) {
    for (const segment of entry.annotationSegments) {
      pushIssue(violations, entry, 5, reverseAnnotationIssue(entry, segment, headByNum));
    }
    if (entry.number < TAGGED_ENTRY_MIN_NUMBER || entry.tag === null) continue;
    for (const targetNum of entry.tag.supersedes) {
      pushIssue(violations, entry, 5, forwardSupersedesIssue(entry, targetNum, headByNum.get(targetNum)));
    }
  }
}

export function checkDecisions(input: CheckDecisionsInput): readonly DecisionViolation[] {
  const headDoc = parseDecisionsDocument(input.head);
  const violations: DecisionViolation[] = [];
  checkRule1(headDoc, violations);
  checkRule2(headDoc, violations);
  if (input.base !== null) checkRule4(parseDecisionsDocument(input.base), headDoc, violations);
  checkRule5(headDoc, violations);
  return violations;
}
