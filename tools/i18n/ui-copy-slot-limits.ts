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
  readonly currentZhLen: number;
  readonly currentEnLen: number;
}

export type SlotLengthException = PendingFixSlotException | IntentionalSlotException;

interface NamedActionSlotSpec {
  readonly placeholders: readonly string[];
  readonly zhMaxFixedWidth: number;
  readonly enMaxFixedChars: number;
}

const REGISTERED_SLOT_KEYS: Readonly<Record<string, SlotCategory>> = {
  "alerts.push.brand_title": "header",
  "board.auth_exchanging_title": "header",
  "board.auth_pair_success_title": "header",
  "board.ci_runners_heading": "header",
  "board.conversations_title": "header",
  "board.desktop_empty_selection_title": "header",
  "board.devices_add_title": "header",
  "board.devices_revoke_dialog_title": "header",
  "board.devices_title": "header",
  "board.empty_title": "header",
  "board.issues_detail_comments_heading": "header",
  "board.issues_detail_prs_heading": "header",
  "board.issues_detail_work_groups_heading": "header",
  "board.mark_read_dot_title": "header",
  "board.page_title": "header",
  "board.pairing_a2hs_title": "header",
  "board.pairing_tips_title": "header",
  "board.pairing_title": "header",
  "board.pin_item_title": "header",
  "board.rename_agent_title": "header",
  "board.sidebar_title": "header",
  "board.unpin_item_title": "header",
  "conversation.context_sheet_title": "header",
  "conversation.empty_not_found_title": "header",
  "conversation.empty_title": "header",
  "conversation.file_picker_title": "header",
  "conversation.rename_title": "header",
  "conversation.slash_picker_title": "header",
  "conversation.stop_confirm_title": "header",
  "questions.askpass_title": "header",
  "quota.selection_failures_heading": "header",
  "quota.selection_samples_heading": "header",
  "quota.selection_skipped_heading": "header",
  "shell_recovery.forbidden_title": "header",
  "shell_recovery.unavailable_title": "header",
  "board.ci_retry": "button",
  "board.devices_add_button": "button",
  "board.devices_add_close": "button",
  "board.devices_add_loading": "button",
  "board.devices_retry": "button",
  "board.devices_revoke_button": "button",
  "board.devices_revoke_cancel": "button",
  "board.devices_revoke_confirm": "button",
  "board.devices_test_push_button": "button",
  "board.error_banner_dismiss": "button",
  "board.issues_detail_close": "button",
  "board.issues_group_pr_open": "button",
  "board.issues_open_on_github": "button",
  "board.page_alert_dismiss": "button",
  "board.page_alert_open": "button",
  "board.pairing_submit": "button",
  "board.pairing_submit_retry": "button",
  "board.push_delivery_alert_dismiss": "button",
  "board.push_enable_button": "button",
  "board.push_reenable_button": "button",
  "board.update_available_action": "button",
  "conversation.composer_picker_retry": "button",
  "conversation.context_sheet_close": "button",
  "conversation.delivery_retry_cancel": "button",
  "conversation.rename_cancel": "button",
  "conversation.stop_button": "button",
  "conversation.stop_cancel_action": "button",
  "conversation.stop_confirm_action": "button",
  "questions.approval_deny_button": "button",
  "questions.ask_next_button": "button",
  "questions.ask_prev_button": "button",
  "questions.ask_submit_button": "button",
  "questions.askpass_approve_button": "button",
  "questions.askpass_reject_button": "button",
  "questions.error_stale_dismiss": "button",
  "questions.refresh_button": "button",
  "quota.window_reset_awaiting_refresh": "button",
  "board.ci_entry": "label",
  "board.ci_runner_kind_github_hosted": "label",
  "board.devices_add_short_code_label": "label",
  "board.devices_current_badge": "label",
  "board.devices_entry": "label",
  "board.devices_push_status_reenable": "label",
  "board.devices_stale_badge": "label",
  "board.issues_entry": "label",
  "board.issues_group_recently_closed": "label",
  "board.more_entry": "label",
  "board.overview_entry": "label",
  "board.pairing_device_name_label": "label",
  "board.pairing_short_code_label": "label",
  "board.quota_entry": "label",
  "board.roles_entry": "label",
  "conversation.diff_single_label": "label",
  "conversation.effort_label": "label",
  "conversation.session_current_badge": "label",
  "conversation.session_item_label": "label",
  "conversation.slash_picker_builtin_badge": "label",
  "conversation.terminal_key_tab": "label",
  "conversation.tool_output_label": "label",
  "conversation.truncated_badge": "label",
  "questions.ask_other_label": "label",
  "questions.ask_recommended_badge": "label",
  "questions.askpass_command_label": "label",
  "questions.askpass_cwd_label": "label",
  "questions.askpass_password_label": "label",
  "questions.askpass_reason_label": "label",
  "questions.askpass_terminal_label": "label",
  "quota.reason_short_account_label_unmapped": "label",
  "quota.selection_quota_status_unavailable": "label",
  "quota.selection_quota_status_unavailable_reason": "label",
  "work_overview.stage_awaiting_judge": "label",
  "board.pairing_device_name_placeholder": "placeholder",
  "board.pairing_short_code_placeholder": "placeholder",
  "board.rename_input_placeholder": "placeholder",
  "conversation.composer_after_deny_placeholder": "placeholder",
  "conversation.composer_placeholder": "placeholder",
  "conversation.composer_placeholder_slash": "placeholder",
  "questions.ask_other_placeholder": "placeholder",
  "approval_clipped.hide_keyboard_and_rotate": "locked_readonly",
  "approval_clipped.hide_keyboard": "locked_readonly",
  "approval_clipped.rotate_portrait": "locked_readonly",
  "approval_clipped.taller_window": "locked_readonly",
  "approval_readonly.unrecognized": "locked_readonly",
  "approval_readonly.too_long": "locked_readonly",
  "approval_readonly.home_path": "locked_readonly",
};

const NAMED_ACTION_SLOT_KEYS: Readonly<Record<string, NamedActionSlotSpec>> = {
  "board.devices_revoke_button_aria": {
    placeholders: ["name"],
    zhMaxFixedWidth: 6,
    enMaxFixedChars: 16,
  },
  "board.open_conversation_aria": {
    placeholders: ["name"],
    zhMaxFixedWidth: 8,
    enMaxFixedChars: 26,
  },
  "board.open_terminal_aria": {
    placeholders: ["name"],
    zhMaxFixedWidth: 10,
    enMaxFixedChars: 28,
  },
  "board.pin_item_aria": {
    placeholders: ["name"],
    zhMaxFixedWidth: 4,
    enMaxFixedChars: 8,
  },
  "board.unpin_item_aria": {
    placeholders: ["name"],
    zhMaxFixedWidth: 6,
    enMaxFixedChars: 10,
  },
  "board.rename_agent_aria": {
    placeholders: ["name"],
    zhMaxFixedWidth: 5,
    enMaxFixedChars: 10,
  },
  "conversation.composer_retry_image_aria": {
    placeholders: ["name"],
    zhMaxFixedWidth: 8,
    enMaxFixedChars: 24,
  },
  "conversation.file_picker_title_with_project": {
    placeholders: ["project"],
    zhMaxFixedWidth: 6,
    enMaxFixedChars: 12,
  },
  "conversation.stop_confirm_title_aria": {
    placeholders: ["name"],
    zhMaxFixedWidth: 7,
    enMaxFixedChars: 20,
  },
  "questions.approval_allow_suggestion": {
    placeholders: ["label", "scope"],
    zhMaxFixedWidth: 10,
    enMaxFixedChars: 20,
  },
  "questions.login_agent_notice": {
    placeholders: ["machine"],
    zhMaxFixedWidth: 10,
    enMaxFixedChars: 34,
  },
  "questions.login_machine_notice": {
    placeholders: ["machine"],
    zhMaxFixedWidth: 10,
    enMaxFixedChars: 34,
  },
};

export const SLOT_LENGTH_EXCEPTIONS: Readonly<Record<string, SlotLengthException>> = {
  "board.desktop_empty_selection_title": {
    category: "header",
    reasonKind: "intentional",
    reason: "仅桌面宽屏空态标题，非手机窄槽。",
    currentZhLen: 10,
    currentEnLen: 35,
  },
  "board.pairing_a2hs_title": {
    category: "header",
    reasonKind: "intentional",
    reason: "主屏幕引导卡片标题，非单行页头。",
    currentZhLen: 10,
    currentEnLen: 33,
  },
  "conversation.empty_not_found_title": {
    category: "header",
    reasonKind: "intentional",
    reason: "整页空态标题，允许多行折行。",
    currentZhLen: 10,
    currentEnLen: 34,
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
    currentZhLen: 23,
    currentEnLen: 102,
  },
  "approval_clipped.hide_keyboard": {
    category: "locked_readonly",
    reasonKind: "intentional",
    reason: "docs/ui-copy.md 定稿句，需说清原因与回终端批。",
    currentZhLen: 19,
    currentEnLen: 79,
  },
  "approval_clipped.rotate_portrait": {
    category: "locked_readonly",
    reasonKind: "intentional",
    reason: "docs/ui-copy.md 定稿句，需说清原因与回终端批。",
    currentZhLen: 18,
    currentEnLen: 80,
  },
  "approval_clipped.taller_window": {
    category: "locked_readonly",
    reasonKind: "intentional",
    reason: "docs/ui-copy.md 定稿句，需说清原因与回终端批。",
    currentZhLen: 18,
    currentEnLen: 84,
  },
  "approval_readonly.unrecognized": {
    category: "locked_readonly",
    reasonKind: "intentional",
    reason: "只读说明须写清原因并提示回终端批。",
    currentZhLen: 16,
    currentEnLen: 85,
  },
  "approval_readonly.too_long": {
    category: "locked_readonly",
    reasonKind: "intentional",
    reason: "只读说明须写清原因并提示回终端批。",
    currentZhLen: 16,
    currentEnLen: 80,
  },
  "approval_readonly.home_path": {
    category: "locked_readonly",
    reasonKind: "intentional",
    reason: "只读说明须写清原因并提示回终端批。",
    currentZhLen: 14,
    currentEnLen: 73,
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
    currentZhLen: 6.5,
    currentEnLen: 21,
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
  "board.devices_add_short_code_label": {
    category: "label",
    reasonKind: "pending_fix",
    reason: "与配对页同槽同义，英文 22 字符偏长，归 #2083 缩短。",
    issue: "#2083",
    currentZhLen: 4,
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
  readonly namedActionSlots?: Readonly<Record<string, NamedActionSlotSpec>>;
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
  if (zhWidth > exception.currentZhLen) {
    violations.push({
      file: zhEntry.file,
      line: zhEntry.line,
      message: `词条 "${key}" 中文长度超过登记值（${String(zhWidth)} > ${String(exception.currentZhLen)}）；intentional 例外同样只许变短。`,
    });
  } else if (zhWidth < exception.currentZhLen) {
    violations.push({
      file: zhEntry.file,
      line: zhEntry.line,
      message: `词条 "${key}" 中文长度已缩短（${String(zhWidth)} < ${String(exception.currentZhLen)}），请同步收紧登记值。`,
    });
  }
  if (enLen > exception.currentEnLen) {
    violations.push({
      file: enEntry.file,
      line: enEntry.line,
      message: `词条 "${key}" 英文长度超过登记值（${String(enLen)} > ${String(exception.currentEnLen)}）；intentional 例外同样只许变短。`,
    });
  } else if (enLen < exception.currentEnLen) {
    violations.push({
      file: enEntry.file,
      line: enEntry.line,
      message: `词条 "${key}" 英文长度已缩短（${String(enLen)} < ${String(exception.currentEnLen)}），请同步收紧登记值。`,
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

function checkNamedActionEntry(
  key: string,
  spec: NamedActionSlotSpec,
  zhEntry: ParsedMessageEntry,
  enEntry: ParsedMessageEntry,
  violations: I18nViolation[],
): void {
  for (const name of spec.placeholders) {
    const token = `{${name}}`;
    if (zhEntry.branches.some((b) => !b.text.includes(token))) {
      violations.push({
        file: zhEntry.file,
        line: zhEntry.line,
        message: `带名字词条 "${key}" 中文缺少占位符 ${token}。`,
      });
    }
    if (enEntry.branches.some((b) => !b.text.includes(token))) {
      violations.push({
        file: enEntry.file,
        line: enEntry.line,
        message: `带名字词条 "${key}" 英文缺少占位符 ${token}。`,
      });
    }
  }
  const zhFixedWidth = maxBranchWidth(zhEntry, computeZhDisplayWidth);
  const enFixedLen = maxBranchWidth(enEntry, computeEnCharLength);
  if (zhFixedWidth === 0 || zhFixedWidth > spec.zhMaxFixedWidth) {
    violations.push({
      file: zhEntry.file,
      line: zhEntry.line,
      message: `带名字词条 "${key}" 中文固定动作宽度 ${String(zhFixedWidth)} 需在 (0, ${String(spec.zhMaxFixedWidth)}] 内，避免名字把动作挤没。`,
    });
  }
  if (enFixedLen === 0 || enFixedLen > spec.enMaxFixedChars) {
    violations.push({
      file: enEntry.file,
      line: enEntry.line,
      message: `带名字词条 "${key}" 英文固定动作长度 ${String(enFixedLen)} 需在 (0, ${String(spec.enMaxFixedChars)}] 内，避免名字把动作挤没。`,
    });
  }
}

export function checkSlotLengthLimits(
  zhEntries: ReadonlyMap<string, ParsedMessageEntry>,
  enEntries: ReadonlyMap<string, ParsedMessageEntry>,
  violations: I18nViolation[],
  options: SlotLengthCheckOptions = {},
): void {
  const registeredSlots = options.registeredSlots ?? REGISTERED_SLOT_KEYS;
  const exceptions = options.exceptions ?? SLOT_LENGTH_EXCEPTIONS;
  const namedActionSlots = options.namedActionSlots ?? NAMED_ACTION_SLOT_KEYS;
  for (const [key, category] of Object.entries(registeredSlots)) {
    const zhEntry = zhEntries.get(key);
    const enEntry = enEntries.get(key);
    if (zhEntry === undefined || enEntry === undefined) continue;
    checkSingleSlot(key, category, zhEntry, enEntry, exceptions[key], violations);
  }
  for (const [key, spec] of Object.entries(namedActionSlots)) {
    const zhEntry = zhEntries.get(key);
    const enEntry = enEntries.get(key);
    if (zhEntry === undefined || enEntry === undefined) continue;
    checkNamedActionEntry(key, spec, zhEntry, enEntry, violations);
  }
}

export function checkSlotDeadKeys(
  allZhEntries: ReadonlyMap<string, ParsedMessageEntry>,
  allEnEntries: ReadonlyMap<string, ParsedMessageEntry>,
  violations: I18nViolation[],
  options: SlotLengthCheckOptions = {},
): void {
  const registeredSlots = options.registeredSlots ?? REGISTERED_SLOT_KEYS;
  const exceptions = options.exceptions ?? SLOT_LENGTH_EXCEPTIONS;
  const namedActionSlots = options.namedActionSlots ?? NAMED_ACTION_SLOT_KEYS;
  const file = "tools/i18n/ui-copy-slot-limits.ts";
  for (const key of Object.keys(registeredSlots)) {
    if (!allZhEntries.has(key) || !allEnEntries.has(key)) {
      violations.push({
        file,
        line: 1,
        message: `小位置登记表包含词典中已不存在的死键 "${key}"，请删除。`,
      });
    }
  }
  for (const key of Object.keys(exceptions)) {
    if (!(key in registeredSlots)) {
      violations.push({
        file,
        line: 1,
        message: `小位置例外表键 "${key}" 未在 REGISTERED_SLOT_KEYS 登记，请清理或补登。`,
      });
    }
    if (!allZhEntries.has(key) || !allEnEntries.has(key)) {
      violations.push({
        file,
        line: 1,
        message: `小位置例外表包含词典中已不存在的死键 "${key}"，请删除。`,
      });
    }
  }
  for (const key of Object.keys(namedActionSlots)) {
    if (!allZhEntries.has(key) || !allEnEntries.has(key)) {
      violations.push({
        file,
        line: 1,
        message: `带名字词条登记表包含词典中已不存在的死键 "${key}"，请删除。`,
      });
    }
  }
}
