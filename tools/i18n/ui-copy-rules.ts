import type { I18nViolation, ParsedMessageEntry } from "./ast-inspect.ts";
import { checkForbiddenProgramNames } from "./ui-copy-program-names.ts";
import { checkSlotLengthLimits } from "./ui-copy-slot-limits.ts";

interface ForbiddenTermRule {
  readonly pattern: RegExp;
  readonly suggestion: string;
}

const ZH_FORBIDDEN_TERMS: readonly ForbiddenTermRule[] = [
  { pattern: /它读到了/u, suggestion: "已读" },
  { pattern: /已?实时连接/u, suggestion: "已连接" },
  { pattern: /标为看过/u, suggestion: "标为已查看" },
  { pattern: /撤销/u, suggestion: "撤掉" },
  { pattern: /再来一个/u, suggestion: "重新生成配对码" },
  { pattern: /正在跑/u, suggestion: "运行中" },
  { pattern: /最近跑完/u, suggestion: "最近完成" },
  { pattern: /该\s*AI/u, suggestion: "这个 AI" },
  { pattern: /目标\s*AI/u, suggestion: "这个 AI" },
  { pattern: /那台电脑/u, suggestion: "对应电脑" },
  { pattern: /目标电脑/u, suggestion: "对应电脑" },
  { pattern: /没有\s*CI\s*运行/u, suggestion: "暂无 CI 运行记录" },
  { pattern: /清单生成的命令/u, suggestion: "接口命令" },
  { pattern: /您/u, suggestion: "你" },
];

const EN_FORBIDDEN_TERMS: readonly ForbiddenTermRule[] = [
  { pattern: /\bRead by AI\b/iu, suggestion: "Read" },
  { pattern: /\bMark\b[^.!?;:]*\bas seen\b/iu, suggestion: "Mark as reviewed" },
  { pattern: /\btarget agent\b/iu, suggestion: "this agent" },
];

const PLACEHOLDER_PATTERN = /\{[A-Za-z][A-Za-z0-9_]*\}/gu;
const TIGHT_HAN_ASCII_PATTERN = /\p{Script=Han}+[A-Za-z0-9]+|[A-Za-z0-9]+\p{Script=Han}+/u;
const DECIMAL_MB_UNIT_PATTERN = /(?<![A-Za-z_])MB(?![A-Za-z0-9_])/u;
const NON_STATUS_TAG_KEY_PREFIX =
  /^(?:errors\.|cli\.(?:error|config|tailscale|service|open)\.)/u;
const STATUS_TAG_KEY_PATTERN =
  /(?:\.(?:status_|tool_status_|delivery_|connection_|ci_group_|ci_conclusion_|ci_runner_(?:online|offline|busy|idle|kind_)|issues_group_)|_(?:badge|readonly|mark)$)/u;
const TRAILING_PUNCTUATION_PATTERN = /[。！？…!?.\s]+$/u;
const TRAILING_MODAL_PARTICLE_PATTERN = /([了呢啦吧])$/u;

function formatBranchKey(entry: ParsedMessageEntry, branchName: string): string {
  return entry.isPlural ? `${entry.key}.${branchName}` : entry.key;
}

function isStatusTagKey(key: string): boolean {
  if (NON_STATUS_TAG_KEY_PREFIX.test(key)) return false;
  return STATUS_TAG_KEY_PATTERN.test(key);
}

function checkForbiddenTerms(
  entry: ParsedMessageEntry,
  branchKey: string,
  text: string,
  rules: readonly ForbiddenTermRule[],
  violations: I18nViolation[],
): void {
  for (const rule of rules) {
    const matched = rule.pattern.exec(text)?.[0];
    if (matched !== undefined) {
      violations.push({
        file: entry.file,
        line: entry.line,
        message: `词条 "${branchKey}" 含有禁用说法 "${matched}"（违反界面文字术语一致规范，见 docs/ui-copy.md）；请改为 "${rule.suggestion}"。`,
      });
    }
  }
}

function checkSharedPunctuationAndUnits(
  entry: ParsedMessageEntry,
  branchKey: string,
  text: string,
  violations: I18nViolation[],
): void {
  if (text.includes("...")) {
    violations.push({
      file: entry.file,
      line: entry.line,
      message: `词条 "${branchKey}" 使用了三点英文省略号 "..."（违反界面文字省略号规范，见 docs/ui-copy.md）；请统一改为单字符省略号 "…"。`,
    });
  }
  const withoutPlaceholders = text.replace(PLACEHOLDER_PATTERN, " ");
  if (DECIMAL_MB_UNIT_PATTERN.test(withoutPlaceholders)) {
    violations.push({
      file: entry.file,
      line: entry.line,
      message: `词条 "${branchKey}" 使用了十进制容量单位 "MB"（违反界面文字容量单位规范，见 docs/ui-copy.md）；请统一改为二进制容量单位 "MiB"。`,
    });
  }
}

function checkZhSpacing(
  entry: ParsedMessageEntry,
  branchKey: string,
  text: string,
  violations: I18nViolation[],
): void {
  const withoutPlaceholders = text.replace(PLACEHOLDER_PATTERN, " ");
  const tightSnippet = TIGHT_HAN_ASCII_PATTERN.exec(withoutPlaceholders)?.[0];
  if (tightSnippet !== undefined) {
    violations.push({
      file: entry.file,
      line: entry.line,
      message: `词条 "${branchKey}" 中英文或数字之间缺少半角空格（命中紧挨片段 "${tightSnippet}"，见 docs/ui-copy.md）；请在汉字与英文字母或数字之间留一个半角空格。`,
    });
  }
}

function checkZhStatusTagTone(
  entry: ParsedMessageEntry,
  branchKey: string,
  text: string,
  violations: I18nViolation[],
): void {
  const withoutOtherWord = text.replace(/其[他它]/gu, "");
  const pronoun = /([它他])/u.exec(withoutOtherWord)?.[1];
  if (pronoun !== undefined) {
    violations.push({
      file: entry.file,
      line: entry.line,
      message: `状态标签词条 "${branchKey}" 不可使用拟人代词 "${pronoun}"（见 docs/ui-copy.md）；请删去 "${pronoun}"，改为直接写对象本身的状态。`,
    });
  }
  const strippedTail = text.trim().replace(TRAILING_PUNCTUATION_PATTERN, "");
  const particle = TRAILING_MODAL_PARTICLE_PATTERN.exec(strippedTail)?.[1];
  if (particle !== undefined) {
    violations.push({
      file: entry.file,
      line: entry.line,
      message: `状态标签词条 "${branchKey}" 句尾不准带语气词 "${particle}"（见 docs/ui-copy.md）；请删去句尾 "${particle}"，改为简洁的状态词。`,
    });
  }
}

function checkZhEntry(entry: ParsedMessageEntry, violations: I18nViolation[]): void {
  const statusTag = isStatusTagKey(entry.key);
  for (const branch of entry.branches) {
    const branchKey = formatBranchKey(entry, branch.name);
    checkForbiddenTerms(entry, branchKey, branch.text, ZH_FORBIDDEN_TERMS, violations);
    checkSharedPunctuationAndUnits(entry, branchKey, branch.text, violations);
    checkZhSpacing(entry, branchKey, branch.text, violations);
    if (statusTag) {
      checkZhStatusTagTone(entry, branchKey, branch.text, violations);
    }
  }
}

function checkEnEntry(entry: ParsedMessageEntry, violations: I18nViolation[]): void {
  for (const branch of entry.branches) {
    const branchKey = formatBranchKey(entry, branch.name);
    checkForbiddenTerms(entry, branchKey, branch.text, EN_FORBIDDEN_TERMS, violations);
    checkSharedPunctuationAndUnits(entry, branchKey, branch.text, violations);
  }
}

export function checkPairedUiCopyEntries(
  zhEntries: ReadonlyMap<string, ParsedMessageEntry>,
  enEntries: ReadonlyMap<string, ParsedMessageEntry>,
  violations: I18nViolation[],
  options?: { readonly includeRepoRatchets?: boolean },
): void {
  for (const zhEntry of zhEntries.values()) {
    checkZhEntry(zhEntry, violations);
  }
  for (const enEntry of enEntries.values()) {
    checkEnEntry(enEntry, violations);
  }
  if (options?.includeRepoRatchets !== false) {
    checkSlotLengthLimits(zhEntries, enEntries, violations);
    checkForbiddenProgramNames(zhEntries, enEntries, violations);
  }
}
