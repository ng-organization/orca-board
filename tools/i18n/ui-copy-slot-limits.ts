import type { I18nViolation, ParsedMessageEntry } from "./ast-inspect.ts";

export type SlotCategory = "header" | "label" | "button" | "placeholder" | "locked_readonly";
export type PendingFixIssue = `#${number}`;

export const PENDING_FIX_ISSUE_PATTERN = /^#\d+$/u;

interface SlotLimitSpec {
  readonly zhMaxWidth: number;
  readonly enMaxChars: number;
}

const SLOT_CATEGORY_LIMITS: Readonly<Record<SlotCategory, SlotLimitSpec>> = {
  header: { zhMaxWidth: 12, enMaxChars: 28 },
  label: { zhMaxWidth: 8, enMaxChars: 20 },
  button: { zhMaxWidth: 8, enMaxChars: 20 },
  placeholder: { zhMaxWidth: 16, enMaxChars: 36 },
  locked_readonly: { zhMaxWidth: 26, enMaxChars: 72 },
};

interface PendingFixSlotException {
  readonly category: SlotCategory;
  readonly reasonKind: "pending_fix";
  readonly reason: string;
  readonly issue: PendingFixIssue;
  readonly currentZhLen: number;
  readonly currentEnLen: number;
}

interface IntentionalSlotException {
  readonly category: SlotCategory;
  readonly reasonKind: "intentional";
  readonly reason: string;
  readonly currentZhLen?: number;
  readonly currentEnLen?: number;
}

export type SlotLengthException = PendingFixSlotException | IntentionalSlotException;

const REGISTERED_SLOT_KEYS: Readonly<Record<string, SlotCategory>> = {
  "shell_recovery.forbidden_title": "header",
  "shell_recovery.unavailable_title": "header",
  "board.page_title": "header",
  "board.desktop_empty_selection_title": "header",
  "board.pairing_tips_title": "header",
  "board.pairing_a2hs_title": "header",
  "conversation.empty_not_found_title": "header",
  "questions.askpass_title": "header",
  "approval_clipped.hide_keyboard_and_rotate": "locked_readonly",
  "approval_clipped.hide_keyboard": "locked_readonly",
  "approval_clipped.rotate_portrait": "locked_readonly",
  "approval_clipped.taller_window": "locked_readonly",
  "approval_readonly.unrecognized": "locked_readonly",
  "approval_readonly.too_long": "locked_readonly",
  "approval_readonly.home_path": "locked_readonly",
  "board.issues_open_on_github": "button",
  "quota.window_reset_awaiting_refresh": "button",
  "board.devices_add_loading": "button",
  "quota.reason_short_account_label_unmapped": "label",
  "board.ci_runner_kind_github_hosted": "label",
  "quota.selection_quota_status_unavailable_reason": "label",
  "board.issues_group_recently_closed": "label",
  "board.devices_push_status_reenable": "label",
  "quota.selection_quota_status_unavailable": "label",
  "board.pairing_short_code_label": "label",
  "work_overview.stage_awaiting_judge": "label",
};

export const SLOT_LENGTH_EXCEPTIONS: Readonly<Record<string, SlotLengthException>> = {
  "board.desktop_empty_selection_title": {
    category: "header",
    reasonKind: "intentional",
    reason: "仅桌面宽屏空态标题，非手机窄槽。",
  },
  "board.pairing_a2hs_title": {
    category: "header",
    reasonKind: "intentional",
    reason: "主屏幕引导卡片标题，非单行页头。",
  },
  "conversation.empty_not_found_title": {
    category: "header",
    reasonKind: "intentional",
    reason: "整页空态标题，允许多行折行。",
  },
  "board.pairing_tips_title": {
    category: "header",
    reasonKind: "pending_fix",
    reason: "英文标题 36 字符偏长，归 #2083 缩短。",
    issue: "#2083",
    currentZhLen: 8.5,
    currentEnLen: 36,
  },
  "questions.askpass_title": {
    category: "header",
    reasonKind: "pending_fix",
    reason: "弹窗页头英文 33 字符在 320px 易折行，归 #2083 缩短。",
    issue: "#2083",
    currentZhLen: 8,
    currentEnLen: 33,
  },
  "approval_clipped.hide_keyboard_and_rotate": {
    category: "locked_readonly",
    reasonKind: "intentional",
    reason: "docs/ui-copy.md 定稿句，需说清原因与回终端批。",
  },
  "approval_clipped.hide_keyboard": {
    category: "locked_readonly",
    reasonKind: "intentional",
    reason: "docs/ui-copy.md 定稿句，需说清原因与回终端批。",
  },
  "approval_clipped.rotate_portrait": {
    category: "locked_readonly",
    reasonKind: "intentional",
    reason: "docs/ui-copy.md 定稿句，需说清原因与回终端批。",
  },
  "approval_clipped.taller_window": {
    category: "locked_readonly",
    reasonKind: "intentional",
    reason: "docs/ui-copy.md 定稿句，需说清原因与回终端批。",
  },
  "approval_readonly.unrecognized": {
    category: "locked_readonly",
    reasonKind: "intentional",
    reason: "只读说明须写清原因并提示回终端批。",
  },
  "approval_readonly.too_long": {
    category: "locked_readonly",
    reasonKind: "intentional",
    reason: "只读说明须写清原因并提示回终端批。",
  },
  "approval_readonly.home_path": {
    category: "locked_readonly",
    reasonKind: "intentional",
    reason: "只读说明须写清原因并提示回终端批。",
  },
  "quota.window_reset_awaiting_refresh": {
    category: "button",
    reasonKind: "pending_fix",
    reason: "英文 24 字符偏长，归 #2083 缩短。",
    issue: "#2083",
    currentZhLen: 8,
    currentEnLen: 24,
  },
  "board.devices_add_loading": {
    category: "button",
    reasonKind: "pending_fix",
    reason: "按钮进行态英文 24 字符偏长，归 #2083 缩短。",
    issue: "#2083",
    currentZhLen: 8,
    currentEnLen: 24,
  },
  "quota.reason_short_account_label_unmapped": {
    category: "label",
    reasonKind: "pending_fix",
    reason: "短原因标签中英均偏长，归 #2083 缩短。",
    issue: "#2083",
    currentZhLen: 11,
    currentEnLen: 40,
  },
  "quota.selection_quota_status_unavailable_reason": {
    category: "label",
    reasonKind: "pending_fix",
    reason: "带变量状态标签中英均超限，归 #2083 缩短或拆为说明行。",
    issue: "#2083",
    currentZhLen: 9,
    currentEnLen: 25,
  },
  "board.issues_group_recently_closed": {
    category: "label",
    reasonKind: "intentional",
    reason: "分组头需明确写出 7 天时间窗口。",
  },
  "board.devices_push_status_reenable": {
    category: "label",
    reasonKind: "pending_fix",
    reason: "英文 23 字符偏长，归 #2083 缩短。",
    issue: "#2083",
    currentZhLen: 7,
    currentEnLen: 23,
  },
  "quota.selection_quota_status_unavailable": {
    category: "label",
    reasonKind: "pending_fix",
    reason: "英文 22 字符偏长，归 #2083 缩短。",
    issue: "#2083",
    currentZhLen: 7,
    currentEnLen: 22,
  },
  "board.pairing_short_code_label": {
    category: "label",
    reasonKind: "pending_fix",
    reason: "英文 22 字符偏长，归 #2083 缩短。",
    issue: "#2083",
    currentZhLen: 4,
    currentEnLen: 22,
  },
  "work_overview.stage_awaiting_judge": {
    category: "label",
    reasonKind: "pending_fix",
    reason: "英文 21 字符超 1 字符，归 #2083 缩短。",
    issue: "#2083",
    currentZhLen: 3,
    currentEnLen: 21,
  },
};

const PLACEHOLDER_PATTERN = /\{[A-Za-z][A-Za-z0-9_]*\}/gu;

function computeZhDisplayWidth(text: string): number {
  const cleaned = text.replace(PLACEHOLDER_PATTERN, "").trim();
  let width = 0;
  for (const ch of cleaned) {
    const code = ch.codePointAt(0) ?? 0;
    width += code <= 0x7f ? 0.5 : 1;
  }
  return width;
}

function computeEnCharLength(text: string): number {
  return text.replace(PLACEHOLDER_PATTERN, "").trim().length;
}

export interface SlotLengthCheckOptions {
  readonly registeredSlots?: Readonly<Record<string, SlotCategory>>;
  readonly exceptions?: Readonly<Record<string, SlotLengthException>>;
}

function maxBranchWidth(entry: ParsedMessageEntry, measure: (text: string) => number): number {
  let max = 0;
  for (const branch of entry.branches) {
    const val = measure(branch.text);
    if (val > max) max = val;
  }
  return max;
}

function checkExceptionValidity(
  key: string,
  entry: ParsedMessageEntry,
  category: SlotCategory,
  exception: SlotLengthException,
  violations: I18nViolation[],
): boolean {
  if (exception.category !== category) {
    violations.push({
      file: entry.file,
      line: entry.line,
      message: `词条 "${key}" 的字数例外类别 "${exception.category}" 与登记类别 "${category}" 不一致。`,
    });
    return false;
  }
  if (exception.reasonKind === "pending_fix" && !PENDING_FIX_ISSUE_PATTERN.test(exception.issue.trim())) {
    violations.push({
      file: entry.file,
      line: entry.line,
      message: `词条 "${key}" 的待修例外（pending_fix）必须填写格式为 #数字 的真实单号。`,
    });
    return false;
  }
  return true;
}

function checkPendingFixRatchet(
  key: string,
  zhEntry: ParsedMessageEntry,
  enEntry: ParsedMessageEntry,
  zhWidth: number,
  enLen: number,
  limit: SlotLimitSpec,
  exception: PendingFixSlotException,
  violations: I18nViolation[],
): void {
  if (zhWidth <= limit.zhMaxWidth && enLen <= limit.enMaxChars) {
    violations.push({
      file: zhEntry.file,
      line: zhEntry.line,
      message: `词条 "${key}" 已改短至 ${exception.category} 上限以内（zh ${String(zhWidth)}/${String(limit.zhMaxWidth)}，en ${String(enLen)}/${String(limit.enMaxChars)}），请删除多余例外。`,
    });
    return;
  }
  if (zhWidth > exception.currentZhLen) {
    violations.push({
      file: zhEntry.file,
      line: zhEntry.line,
      message: `词条 "${key}" 中文长度变长（${String(zhWidth)} > 登记值 ${String(exception.currentZhLen)}）；单向棘轮只许变短。`,
    });
  } else if (zhWidth < exception.currentZhLen) {
    violations.push({
      file: zhEntry.file,
      line: zhEntry.line,
      message: `词条 "${key}" 中文长度已缩短（${String(zhWidth)} < 登记值 ${String(exception.currentZhLen)}），请同步更新或删除例外。`,
    });
  }
  if (enLen > exception.currentEnLen) {
    violations.push({
      file: enEntry.file,
      line: enEntry.line,
      message: `词条 "${key}" 英文长度变长（${String(enLen)} > 登记值 ${String(exception.currentEnLen)}）；单向棘轮只许变短。`,
    });
  } else if (enLen < exception.currentEnLen) {
    violations.push({
      file: enEntry.file,
      line: enEntry.line,
      message: `词条 "${key}" 英文长度已缩短（${String(enLen)} < 登记值 ${String(exception.currentEnLen)}），请同步更新或删除例外。`,
    });
  }
}

function checkIntentionalRatchet(
  key: string,
  zhEntry: ParsedMessageEntry,
  enEntry: ParsedMessageEntry,
  zhWidth: number,
  enLen: number,
  limit: SlotLimitSpec,
  exception: IntentionalSlotException,
  violations: I18nViolation[],
): void {
  if (zhWidth <= limit.zhMaxWidth && enLen <= limit.enMaxChars) {
    violations.push({
      file: zhEntry.file,
      line: zhEntry.line,
      message: `词条 "${key}" 已在 ${exception.category} 上限以内（zh ${String(zhWidth)}/${String(limit.zhMaxWidth)}，en ${String(enLen)}/${String(limit.enMaxChars)}），请删除多余例外。`,
    });
    return;
  }
  if (exception.currentZhLen !== undefined && zhWidth > exception.currentZhLen) {
    violations.push({
      file: zhEntry.file,
      line: zhEntry.line,
      message: `词条 "${key}" 中文长度超过登记值（${String(zhWidth)} > ${String(exception.currentZhLen)}）。`,
    });
  }
  if (exception.currentEnLen !== undefined && enLen > exception.currentEnLen) {
    violations.push({
      file: enEntry.file,
      line: enEntry.line,
      message: `词条 "${key}" 英文长度超过登记值（${String(enLen)} > ${String(exception.currentEnLen)}）。`,
    });
  }
}

function checkSingleSlot(
  key: string,
  category: SlotCategory,
  zhEntry: ParsedMessageEntry,
  enEntry: ParsedMessageEntry,
  exception: SlotLengthException | undefined,
  violations: I18nViolation[],
): void {
  const limit = SLOT_CATEGORY_LIMITS[category];
  const zhWidth = maxBranchWidth(zhEntry, computeZhDisplayWidth);
  const enLen = maxBranchWidth(enEntry, computeEnCharLength);
  if (exception === undefined) {
    if (zhWidth > limit.zhMaxWidth) {
      violations.push({
        file: zhEntry.file,
        line: zhEntry.line,
        message: `小位置词条 "${key}"（${category}）中文显示宽度 ${String(zhWidth)} 超过上限 ${String(limit.zhMaxWidth)}。`,
      });
    }
    if (enLen > limit.enMaxChars) {
      violations.push({
        file: enEntry.file,
        line: enEntry.line,
        message: `小位置词条 "${key}"（${category}）英文长度 ${String(enLen)} 超过上限 ${String(limit.enMaxChars)}。`,
      });
    }
    return;
  }
  if (!checkExceptionValidity(key, zhEntry, category, exception, violations)) return;
  if (exception.reasonKind === "pending_fix") {
    checkPendingFixRatchet(key, zhEntry, enEntry, zhWidth, enLen, limit, exception, violations);
    return;
  }
  checkIntentionalRatchet(key, zhEntry, enEntry, zhWidth, enLen, limit, exception, violations);
}

export function checkSlotLengthLimits(
  zhEntries: ReadonlyMap<string, ParsedMessageEntry>,
  enEntries: ReadonlyMap<string, ParsedMessageEntry>,
  violations: I18nViolation[],
  options: SlotLengthCheckOptions = {},
): void {
  const registeredSlots = options.registeredSlots ?? REGISTERED_SLOT_KEYS;
  const exceptions = options.exceptions ?? SLOT_LENGTH_EXCEPTIONS;
  for (const [key, category] of Object.entries(registeredSlots)) {
    const zhEntry = zhEntries.get(key);
    const enEntry = enEntries.get(key);
    if (zhEntry === undefined || enEntry === undefined) continue;
    checkSingleSlot(key, category, zhEntry, enEntry, exceptions[key], violations);
  }
}
