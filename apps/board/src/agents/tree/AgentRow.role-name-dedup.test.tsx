// @vitest-environment happy-dom
import type { AgentSummary } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { cleanup, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  SIDEBAR_DESKTOP_WIDTH, SIDEBAR_PHONE_WIDTH, countTextOccurrences, isoMinutesBeforeNow,
  makeSidebarAgentSummary, renderConversationHeaderElement, renderSidebarRowElement, visibleTextOf,
} from "../../testing/agents-tree/agent-row-render-test-fixture.tsx";

function makeAgent(name: string, roleLabel: string | null): AgentSummary {
  return makeSidebarAgentSummary("t51", {
    name,
    statusSince: isoMinutesBeforeNow(3),
    lastActivityAt: isoMinutesBeforeNow(3),
    activity: "正在整理待分发工单与优先级",
    turnSeq: 1,
    conversationSeq: 1,
    roleLabel,
  });
}

function mountRow(width: number, locale: Locale, agent: AgentSummary) {
  const row = renderSidebarRowElement({ width, locale, agent });
  return {
    row,
    visible: visibleTextOf(row),
    roleTags: row.querySelectorAll('[data-label-key="role"]'),
    rowAria: row.getAttribute("aria-label") ?? "",
    openAria: screen.getByTestId(`agent-open-${agent.id}`).getAttribute("aria-label") ?? "",
  };
}

function mountHeaderMeta(locale: Locale, agent: AgentSummary): { readonly heading: string; readonly visibleMeta: string } {
  renderConversationHeaderElement(agent, locale);
  return {
    heading: screen.getByRole("heading", { level: 2 }).textContent.trim(),
    visibleMeta: visibleTextOf(screen.getByTestId("conversation-header-meta")),
  };
}

afterEach(cleanup);

describe("验收标准第 5 条：名字就是「对接」「调度」等角色名时在中英文界面只写一遍", () => {
  it.each([
    { name: "对接", role: "liaison", word: "对接", ariaExpected: "角色：对接" },
    { name: "调度", role: "dispatcher", word: "调度", ariaExpected: "角色：调度" },
  ])(
    "验收标准第 5 条（中文 · $name）：电脑左栏、手机两行画法与对话页头里「$word」只出现一次，读屏仍保留角色说明",
    ({ name, role, word, ariaExpected }) => {
      const agent = makeAgent(name, role);

      const desktop = mountRow(SIDEBAR_DESKTOP_WIDTH, "zh-CN", agent);
      expect(desktop.roleTags).toHaveLength(0);
      expect(countTextOccurrences(desktop.visible, word), `电脑左栏可见文字：${desktop.visible}`).toBe(1);
      expect(desktop.rowAria).toContain(ariaExpected);
      expect(desktop.openAria).toContain(ariaExpected);

      const phone = mountRow(SIDEBAR_PHONE_WIDTH, "zh-CN", agent);
      expect(countTextOccurrences(phone.visible, word), `手机两行可见文字：${phone.visible}`).toBe(1);
      expect(phone.rowAria).toContain(ariaExpected);
      expect(phone.openAria).toContain(ariaExpected);

      const header = mountHeaderMeta("zh-CN", agent);
      expect(header.heading).toBe(name);
      expect(header.visibleMeta).toBe("Claude Code·处理中");
      expect(header.visibleMeta).not.toContain(word);
    },
  );

  it.each([
    { name: "Liaison", role: "liaison", word: "Liaison", ariaExpected: "Role: Liaison" },
    { name: "Dispatcher", role: "dispatcher", word: "Dispatcher", ariaExpected: "Role: Dispatcher" },
  ])(
    "验收标准第 5 条（英文 · $name）：电脑左栏、手机两行画法与对话页头里「$word」只出现一次",
    ({ name, role, word, ariaExpected }) => {
      const agent = makeAgent(name, role);

      const desktop = mountRow(SIDEBAR_DESKTOP_WIDTH, "en", agent);
      expect(desktop.roleTags).toHaveLength(0);
      expect(countTextOccurrences(desktop.visible, word), `Desktop visible: ${desktop.visible}`).toBe(1);
      expect(desktop.rowAria).toContain(ariaExpected);

      const phone = mountRow(SIDEBAR_PHONE_WIDTH, "en", agent);
      expect(countTextOccurrences(phone.visible, word), `Phone visible: ${phone.visible}`).toBe(1);
      expect(phone.rowAria).toContain(ariaExpected);

      const header = mountHeaderMeta("en", agent);
      expect(header.heading).toBe(name);
      expect(header.visibleMeta).toBe("Claude Code·Processing");
    },
  );
});

describe("验收标准第 5 条：「对接：甲」前缀与异名角色标签的回归及边界保护", () => {
  it("验收标准第 5 条（回归保护）：「对接：甲」在电脑左栏、手机两行画法与对话页头都保持原有展示方式", () => {
    const prefixed = makeAgent("对接：甲", "liaison");

    const desktop = mountRow(SIDEBAR_DESKTOP_WIDTH, "zh-CN", prefixed);
    expect(desktop.roleTags).toHaveLength(0);
    expect(desktop.visible).toContain("对接：甲");
    expect(countTextOccurrences(desktop.visible, "对接")).toBe(1);

    const phone = mountRow(SIDEBAR_PHONE_WIDTH, "zh-CN", prefixed);
    expect(phone.visible).not.toContain("对接：甲");
    expect(phone.visible).toContain("甲");
    expect(countTextOccurrences(phone.visible, "对接")).toBe(1);

    const header = mountHeaderMeta("zh-CN", prefixed);
    expect(header.heading).toBe("对接：甲");
    expect(header.visibleMeta).toBe("Claude Code·处理中");
  });

  it("验收标准第 5 条（边界保护）：名字等于另一个角色名（「验收」配 lead）时仍照常显示真实角色标签", () => {
    const mismatched = makeAgent("验收", "lead");
    const desktop = mountRow(SIDEBAR_DESKTOP_WIDTH, "zh-CN", mismatched);
    expect(desktop.roleTags).toHaveLength(1);
    expect(desktop.visible).toContain("负责人");
  });
});
