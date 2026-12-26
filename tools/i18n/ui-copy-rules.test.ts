import { expect, it } from "vitest";
import type { I18nViolation, ParsedMessageEntry } from "./ast-inspect.ts";
import {
  PROGRAM_NAME_EXCEPTIONS,
  checkForbiddenProgramNames,
  checkProgramNameDeadKeys,
} from "./ui-copy-program-names.ts";
import { checkPairedUiCopyEntries } from "./ui-copy-rules.ts";
import {
  SLOT_LENGTH_EXCEPTIONS,
  checkSlotDeadKeys,
  checkSlotLengthLimits,
  type SlotCategory,
  type SlotLengthException,
} from "./ui-copy-slot-limits.ts";

function makeSingleEntry(file: string, line: number, key: string, text: string): ParsedMessageEntry {
  return {
    key,
    file,
    line,
    placeholders: [],
    branches: [{ name: "default", text }],
    isPlural: false,
  };
}

function runPairCheck(
  pairs: readonly { readonly key: string; readonly zh: string; readonly en: string }[],
): readonly I18nViolation[] {
  const zhMap = new Map<string, ParsedMessageEntry>();
  const enMap = new Map<string, ParsedMessageEntry>();
  pairs.forEach((item, index) => {
    const line = index + 2;
    zhMap.set(item.key, makeSingleEntry("packages/i18n/zh-CN/board.ts", line, item.key, item.zh));
    enMap.set(item.key, makeSingleEntry("packages/i18n/en/board.ts", line, item.key, item.en));
  });
  const violations: I18nViolation[] = [];
  checkPairedUiCopyEntries(zhMap, enMap, violations);
  return violations;
}

it("实时连接去重：命中「已实时连接」只报一次，单独「实时连接」同样提示改为「已连接」", () => {
  const violations = runPairCheck([
    { key: "board.conn_a", zh: "当前已实时连接", en: "Live" },
    { key: "board.conn_b", zh: "保持实时连接", en: "Connected" },
  ]);
  const aHits = violations.filter((v) => v.message.includes("board.conn_a"));
  const bHits = violations.filter((v) => v.message.includes("board.conn_b"));
  expect(aHits).toHaveLength(1);
  expect(aHits[0]?.message).toContain("已实时连接");
  expect(aHits[0]?.message).toContain("已连接");
  expect(bHits).toHaveLength(1);
  expect(bHits[0]?.message).toContain("实时连接");
  expect(bHits[0]?.message).toContain("已连接");
});

it("指代与英文补充词条：拦下目标 AI、目标电脑、target agent 与带占位符的 Mark ... as seen，放行 Target machine", () => {
  const bad = runPairCheck([
    { key: "board.ref_target_ai", zh: "目标 AI 未响应", en: "Target agent is unresponsive" },
    { key: "board.ref_target_host", zh: "目标电脑离线", en: "Target machine offline" },
    { key: "board.mark_item", zh: "将 {name} 标为已查看", en: "Mark {name} as seen" },
  ]);
  const byKey = (key: string): readonly I18nViolation[] =>
    bad.filter((v) => v.message.includes(key));

  expect(byKey("board.ref_target_ai")).toHaveLength(2);
  expect(byKey("board.ref_target_ai").map((v) => v.message).join("\n")).toContain("这个 AI");
  expect(byKey("board.ref_target_ai").map((v) => v.message).join("\n")).toContain("this agent");
  expect(byKey("board.ref_target_host")).toHaveLength(1);
  expect(byKey("board.ref_target_host")[0]?.message).toContain("对应电脑");
  expect(byKey("board.mark_item")).toHaveLength(1);
  expect(byKey("board.mark_item")[0]?.message).toContain("Mark {name} as seen");
  expect(byKey("board.mark_item")[0]?.message).toContain("Mark as reviewed");
});

it("状态标签边界：「其他」不误报拟人代词「他」，长句诊断键不误归为状态标签，尾标点前空格与 _mark / _readonly 受检", () => {
  const clean = runPairCheck([
    { key: "board.ci_conclusion_other", zh: "其他", en: "Other" },
    {
      key: "cli.tailscale.issue.status_failed",
      zh: "读取状态失败，已经在后台重试了。",
      en: "Failed to read status.",
    },
  ]);
  expect(clean).toEqual([]);

  const bad = runPairCheck([
    { key: "board.agent_waiting_mark", zh: "它在等你…", en: "Waiting" },
    { key: "board.plain_terminal_readonly", zh: "只读吧！", en: "Read-only" },
    { key: "board.status_done_spaced_punct", zh: "完成了 。", en: "Completed" },
  ]);
  expect(bad.map((v) => v.message).join("\n")).toContain("board.agent_waiting_mark");
  expect(bad.map((v) => v.message).join("\n")).toContain("board.plain_terminal_readonly");
  const spacedPunctHits = bad.filter((v) => v.message.includes("board.status_done_spaced_punct"));
  expect(spacedPunctHits).toHaveLength(1);
  expect(spacedPunctHits[0]?.message).toContain("了");
});

it("MB 容量单位边界：中英紧贴数字的 8MB 均拦下，SMB 与 {MB} 占位符放行", () => {
  const clean = runPairCheck([
    { key: "board.protocol_smb", zh: "支持 SMB 共享", en: "Supports SMB share" },
    { key: "board.placeholder_mb", zh: "上限 {MB}", en: "Limit {MB}" },
  ]);
  expect(clean).toEqual([]);

  const bad = runPairCheck([
    { key: "conversation.tight_mb", zh: "单张图片不超过 8MB", en: "Max 8MB per image" },
  ]);
  expect(bad).toHaveLength(2);
  expect(bad.map((v) => v.file)).toEqual([
    "packages/i18n/zh-CN/board.ts",
    "packages/i18n/en/board.ts",
  ]);
  for (const violation of bad) {
    expect(violation.message).toContain("conversation.tight_mb");
    expect(violation.message).toContain("MiB");
  }
});

it("英文 Mark ... as seen 跨句边界：分号隔开的跨句长提示不误报", () => {
  const clean = runPairCheck([
    {
      key: "board.mark_clause_hint",
      zh: "勾选此项；详见日志。",
      en: "Mark this option; as seen in logs.",
    },
  ]);
  expect(clean).toEqual([]);
});

it("小位置字数检查：超长 button、header、locked_readonly 均报红", () => {
  const registeredSlots: Readonly<Record<string, SlotCategory>> = {
    "demo.button": "button",
    "demo.header": "header",
    "demo.locked": "locked_readonly",
  };
  const zhMap = new Map([
    ["demo.button", makeSingleEntry("zh.ts", 1, "demo.button", "正在生成新的配对码请稍等")],
    ["demo.header", makeSingleEntry("zh.ts", 2, "demo.header", "请输入密码以批准这条命令执行")],
    [
      "demo.locked",
      makeSingleEntry(
        "zh.ts",
        3,
        "demo.locked",
        "审批框里包含了主目录路径，看板无法完整显示，请回到终端里亲自批准这条命令",
      ),
    ],
  ]);
  const enMap = new Map([
    ["demo.button", makeSingleEntry("en.ts", 1, "demo.button", "Generating a brand new pairing code now")],
    ["demo.header", makeSingleEntry("en.ts", 2, "demo.header", "Enter your password to approve this command execution")],
    [
      "demo.locked",
      makeSingleEntry(
        "en.ts",
        3,
        "demo.locked",
        "The approval box contains a home directory path so the board cannot approve it here; approve in its terminal.",
      ),
    ],
  ]);
  const violations: I18nViolation[] = [];
  checkSlotLengthLimits(zhMap, enMap, violations, { registeredSlots, exceptions: {} });
  const msg = violations.map((v) => v.message).join("\n");
  expect(msg).toContain("demo.button");
  expect(msg).toContain("demo.header");
  expect(msg).toContain("demo.locked");
});

it("字数例外单向棘轮：再长就红、低于登记值就红、改短进上限没删例外也红", () => {
  const registeredSlots: Readonly<Record<string, SlotCategory>> = {
    "demo.button": "button",
  };
  const exceptions: Readonly<Record<string, SlotLengthException>> = {
    "demo.button": {
      category: "button",
      reasonKind: "pending_fix",
      reason: "测试待修例外",
      issue: "#1622",
      currentZhLen: 9,
      currentEnLen: 24,
    },
  };
  const runDemo = (zh: string, en: string): readonly I18nViolation[] => {
    const zhMap = new Map([["demo.button", makeSingleEntry("zh.ts", 1, "demo.button", zh)]]);
    const enMap = new Map([["demo.button", makeSingleEntry("en.ts", 1, "demo.button", en)]]);
    const list: I18nViolation[] = [];
    checkSlotLengthLimits(zhMap, enMap, list, { registeredSlots, exceptions });
    return list;
  };

  expect(runDemo("一二三四五六七八九十", "123456789012345678901234").map((v) => v.message).join("\n")).toContain("只许变短");
  expect(runDemo("一二三四五六七八九", "12345678901234567890123").map((v) => v.message).join("\n")).toContain("已缩短");
  expect(runDemo("确定", "OK").map((v) => v.message).join("\n")).toContain("请删除多余例外");
  expect(runDemo("一二三四五六七八九", "123456789012345678901234")).toEqual([]);
});

it("字数例外理由类型：pending_fix 缺单号报红，intentional 允许无单号", () => {
  const registeredSlots: Readonly<Record<string, SlotCategory>> = {
    "demo.pending": "button",
    "demo.intentional": "button",
  };
  const missingIssueEntry: SlotLengthException = {
    category: "button",
    reasonKind: "pending_fix",
    reason: "漏填单号",
    issue: "#1622",
    currentZhLen: 9,
    currentEnLen: 22,
  };
  Object.defineProperty(missingIssueEntry, "issue", { value: "", enumerable: true });
  const exceptions: Readonly<Record<string, SlotLengthException>> = {
    "demo.pending": missingIssueEntry,
    "demo.intentional": {
      category: "button",
      reasonKind: "intentional",
      reason: "故意保留",
      currentZhLen: 9,
      currentEnLen: 22,
    },
  };
  const zhMap = new Map([
    ["demo.pending", makeSingleEntry("zh.ts", 1, "demo.pending", "一二三四五六七八九")],
    ["demo.intentional", makeSingleEntry("zh.ts", 2, "demo.intentional", "一二三四五六七八九")],
  ]);
  const enMap = new Map([
    ["demo.pending", makeSingleEntry("en.ts", 1, "demo.pending", "1234567890123456789012")],
    ["demo.intentional", makeSingleEntry("en.ts", 2, "demo.intentional", "1234567890123456789012")],
  ]);
  const violations: I18nViolation[] = [];
  checkSlotLengthLimits(zhMap, enMap, violations, { registeredSlots, exceptions });
  expect(violations).toHaveLength(1);
  expect(violations[0]?.message).toContain("demo.pending");
  expect(violations[0]?.message).toContain("pending_fix");
});

it("程序名禁入界面：orca run / herdr-core / mcp__ 报红，cli.* 与 errors.askpass.* 放行，混入未登记程序名仍报红", () => {
  const violations = runPairCheck([
    { key: "board.leak_run", zh: "请运行 orca run 启动", en: "Run orca run" },
    { key: "board.leak_hc", zh: "连接 herdr-core 失败", en: "Failed to reach herdr-core" },
    { key: "board.leak_mcp", zh: "调用 mcp__tool 出错", en: "Error calling mcp__tool" },
    { key: "cli.help_run", zh: "用法：orca run", en: "Usage: orca run" },
    { key: "errors.askpass.demo", zh: "请启动 orca serve", en: "Start orca serve" },
    {
      key: "board.pairing_tips_body",
      zh: "运行 orca pair，或检查 herdr-core 状态",
      en: "Run orca pair or check herdr-core",
    },
  ]);
  const msg = violations.map((v) => v.message).join("\n");
  expect(msg).toContain("board.leak_run");
  expect(msg).toContain("board.leak_hc");
  expect(msg).toContain("board.leak_mcp");
  expect(msg).not.toContain("cli.help_run");
  expect(msg).not.toContain("errors.askpass.demo");
  expect(msg).toContain("board.pairing_tips_body");
  expect(msg).toContain("herdr-core");
  expect(msg).not.toContain('"orca pair"');
});

it("删掉现有例外表条目会让真实词条变红（锁定关键例外存在）", () => {
  const slotWithoutAskpass = Object.fromEntries(
    Object.entries(SLOT_LENGTH_EXCEPTIONS).filter(([key]) => key !== "questions.askpass_title"),
  );
  const zhSlot = new Map([
    ["questions.askpass_title", makeSingleEntry("zh.ts", 1, "questions.askpass_title", "输入密码批准命令")],
  ]);
  const enSlot = new Map([
    ["questions.askpass_title", makeSingleEntry("en.ts", 1, "questions.askpass_title", "Enter password to approve command")],
  ]);
  const slotViolations: I18nViolation[] = [];
  checkSlotLengthLimits(zhSlot, enSlot, slotViolations, { exceptions: slotWithoutAskpass });
  expect(slotViolations.map((v) => v.message).join("\n")).toContain("questions.askpass_title");

  const progWithoutEmptyBody = Object.fromEntries(
    Object.entries(PROGRAM_NAME_EXCEPTIONS).filter(([key]) => key !== "board.empty_body"),
  );
  const zhProg = new Map([
    ["board.empty_body", makeSingleEntry("zh.ts", 1, "board.empty_body", "在 herdr-core 里启动")],
  ]);
  const enProg = new Map([
    ["board.empty_body", makeSingleEntry("en.ts", 1, "board.empty_body", "Start in herdr-core")],
  ]);
  const progViolations: I18nViolation[] = [];
  checkForbiddenProgramNames(zhProg, enProg, progViolations, { exceptions: progWithoutEmptyBody });
  expect(progViolations.map((v) => v.message).join("\n")).toContain("board.empty_body");
});

it("小位置限字数接入 checkPairedUiCopyEntries：覆盖 placeholder、同槽短码标签与已登记按钮", () => {
  const violations = runPairCheck([
    {
      key: "conversation.composer_placeholder",
      zh: "这是一条超过十六个字的输入框提示文字测试内容",
      en: "This composer placeholder is far longer than thirty six characters",
    },
    {
      key: "board.devices_add_short_code_label",
      zh: "超过八个字的短码标签文字",
      en: "This short code label is far too long for narrow slot",
    },
    {
      key: "board.issues_open_on_github",
      zh: "在外部网页中立即打开这张工单页面",
      en: "Open this issue directly on GitHub right now",
    },
  ]);
  const msg = violations.map((v) => v.message).join("\n");
  expect(msg).toContain("conversation.composer_placeholder");
  expect(msg).toContain("board.devices_add_short_code_label");
  expect(msg).toContain("board.issues_open_on_github");
});

it("字数例外 intentional 同样锁住当前长度：再加长必须报红", () => {
  const violations = runPairCheck([
    {
      key: "board.issues_group_recently_closed",
      zh: "最近 7 天关掉并且已经完成归档整理的全部历史工单列表",
      en: "Recently closed in the last 7 days and archived for historical review",
    },
  ]);
  const msg = violations.map((v) => v.message).join("\n");
  expect(msg).toContain("board.issues_group_recently_closed");
});

it("程序名禁入界面：拦下 orca open、禁词移除后残留例外报红、无效例外双语只报一次", () => {
  const violations = runPairCheck([
    {
      key: "board.leak_open",
      zh: "请运行 orca open 打开看板",
      en: "Run orca open to launch the board",
    },
    {
      key: "board.empty_body",
      zh: "在终端里启动后，会自动按项目出现在这里。",
      en: "Start an agent in your terminal and it appears here by project.",
    },
  ]);
  const msg = violations.map((v) => v.message).join("\n");
  expect(msg).toContain("board.leak_open");
  expect(msg).toContain("board.empty_body");

  const zhMap = new Map([
    ["board.empty_allowed_demo", makeSingleEntry("zh.ts", 1, "board.empty_allowed_demo", "普通说明")],
  ]);
  const enMap = new Map([
    ["board.empty_allowed_demo", makeSingleEntry("en.ts", 1, "board.empty_allowed_demo", "Plain text")],
  ]);
  const emptyAllowedViolations: I18nViolation[] = [];
  checkForbiddenProgramNames(zhMap, enMap, emptyAllowedViolations, {
    exceptions: {
      "board.empty_allowed_demo": {
        reasonKind: "intentional",
        reason: "测试空放行列表只报一次",
        allowedCommands: [],
      },
    },
  });
  expect(emptyAllowedViolations).toHaveLength(1);
});

it("死键检查、带名字词条与未命中 allowedCommands 双向棘轮均会报红", () => {
  const zhMap = new Map([
    ["board.pin_item_aria", makeSingleEntry("zh.ts", 1, "board.pin_item_aria", "置顶")],
    ["board.unused_cmd_demo", makeSingleEntry("zh.ts", 2, "board.unused_cmd_demo", "请运行 orca pair")],
  ]);
  const enMap = new Map([
    ["board.pin_item_aria", makeSingleEntry("en.ts", 1, "board.pin_item_aria", "Pin")],
    ["board.unused_cmd_demo", makeSingleEntry("en.ts", 2, "board.unused_cmd_demo", "Run orca pair")],
  ]);
  const slotViolations: I18nViolation[] = [];
  checkSlotLengthLimits(zhMap, enMap, slotViolations);
  expect(slotViolations.map((v) => v.message).join("\n")).toContain("board.pin_item_aria");

  const deadSlotViolations: I18nViolation[] = [];
  checkSlotDeadKeys(new Map(), new Map(), deadSlotViolations, {
    registeredSlots: { "ghost.key": "button" },
    exceptions: {},
    namedActionSlots: {},
  });
  expect(deadSlotViolations.map((v) => v.message).join("\n")).toContain("ghost.key");

  const deadProgViolations: I18nViolation[] = [];
  checkProgramNameDeadKeys(new Map(), new Map(), deadProgViolations, {
    exceptions: {
      "ghost.prog": {
        reasonKind: "intentional",
        reason: "测试死键",
        allowedCommands: ["orca pair"],
      },
    },
  });
  expect(deadProgViolations.map((v) => v.message).join("\n")).toContain("ghost.prog");

  const unusedCmdViolations: I18nViolation[] = [];
  checkForbiddenProgramNames(zhMap, enMap, unusedCmdViolations, {
    exceptions: {
      "board.unused_cmd_demo": {
        reasonKind: "intentional",
        reason: "测试多余命令",
        allowedCommands: ["orca pair", "orca serve"],
      },
    },
  });
  expect(unusedCmdViolations.map((v) => v.message).join("\n")).toContain("orca serve");
});
