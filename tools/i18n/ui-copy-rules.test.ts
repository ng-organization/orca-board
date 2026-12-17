import { expect, it } from "vitest";
import type { I18nViolation, ParsedMessageEntry } from "./ast-inspect.ts";
import { checkPairedUiCopyEntries } from "./ui-copy-rules.ts";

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
