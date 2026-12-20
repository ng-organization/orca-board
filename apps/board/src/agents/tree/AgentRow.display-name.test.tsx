// @vitest-environment happy-dom
import {
  AgentIdSchema,
  AgentSummarySchema,
  type AgentSummary,
} from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AgentRow } from "./AgentRow.tsx";

// #696 验收（看板端）：旁活角色 researcher / side_reviewer / prototyper 的角色小标显示中文（英文界面也有翻译，
// 不显示原词）；名字已经以「<角色中文名>：」开头时不再另挂角色小标，读屏文字里照旧读得到角色。
// 从外面看：渲染 AgentRow，读 `[data-label-key="role"]` 小标、行和打开按钮的 aria-label。

const AGENT_ID = AgentIdSchema.parse("m1:t1");
const NOW_MS = Date.parse("2026-12-09T10:10:00.000Z");

function makeAgent(name: string, roleLabel: string | null): AgentSummary {
  return AgentSummarySchema.parse({
    id: AGENT_ID,
    terminalId: "m1:t1",
    machineCode: "m1",
    machineLabel: null,
    projectId: "local:m1:aaaaaaaaaaaaaaaa",
    name,
    provider: "claude_code",
    status: "idle",
    waitingKind: null,
    statusSince: "2026-12-09T10:00:00.000Z",
    activity: null,
    turnSeq: 1,
    conversationSeq: 1,
    parentTerminalId: null,
    roleLabel,
    groupLabel: null,
  });
}

afterEach(cleanup);

function renderRow(locale: Locale, agent: AgentSummary, isSidebar: boolean) {
  render(
    <ul role="tree">
      <AgentRow
        locale={locale}
        agent={agent}
        isSidebar={isSidebar}
        referenceNowMs={NOW_MS}
        isSelected={false}
        tabIndex={0}
        onSelectAgent={() => undefined}
        onMarkReadAgent={() => undefined}
      />
    </ul>,
  );
  const row = screen.getByRole("treeitem");
  return {
    row,
    roleTags: row.querySelectorAll('[data-label-key="role"]'),
    rowAria: row.getAttribute("aria-label") ?? "",
    openAria: screen.getByTestId(`agent-open-${AGENT_ID}`).getAttribute("aria-label") ?? "",
  };
}

const SIDE_ROLES_ZH = [
  ["researcher", "调研"],
  ["side_reviewer", "独立审查"],
  ["prototyper", "原型"],
] as const;

describe.each([
  ["左栏", true],
  ["首页列表", false],
] as const)("#696 角色小标（%s）", (...[, isSidebar]) => {
  it.each(SIDE_ROLES_ZH)(
    "期望第 3 条 中文界面：role=%s 的角色小标显示「%s」，不显示英文原词",
    (role, zh) => {
      const { roleTags } = renderRow("zh-CN", makeAgent("修复登录页", role), isSidebar);
      expect(roleTags, "行上有且只有一个角色小标").toHaveLength(1);
      const text = (roleTags[0]?.textContent ?? "").trim();
      expect(text, `role=${role} 显示中文`).toBe(zh);
      expect(text, "不显示英文原词").not.toContain(role);
    },
  );

  it.each(SIDE_ROLES_ZH.map(([role]) => role))(
    "期望第 3 条 英文界面：role=%s 的角色小标有英文翻译，不显示原词（如带下划线的 side_reviewer）",
    (role) => {
      const { roleTags } = renderRow("en", makeAgent("Fix sign-in page", role), isSidebar);
      expect(roleTags, "行上有且只有一个角色小标").toHaveLength(1);
      const text = (roleTags[0]?.textContent ?? "").trim();
      expect(text.length, "小标不是空的").toBeGreaterThan(0);
      expect(text, "不显示原词").not.toBe(role);
      expect(text, "不显示带下划线的原词").not.toContain("_");
    },
  );

  it("期望第 2 条 / 验收 e2e 同款：role=lead、名字「负责人：首页项目卡」时不再另挂「负责人」小标，读屏照旧读得到角色", () => {
    const { row, roleTags, rowAria, openAria } = renderRow("zh-CN", makeAgent("负责人：首页项目卡", "lead"), isSidebar);
    expect(roleTags, "不渲染可见角色小标 [data-label-key=role]").toHaveLength(0);
    expect(row.textContent, "行上显示名字").toContain("负责人：首页项目卡");
    expect(row.textContent.split("负责人").length - 1, "行上看得到的「负责人」只出现在名字里一次").toBe(1);
    expect(rowAria, "行的读屏文字照旧带角色「角色：负责人」").toContain("角色：负责人");
    expect(openAria, "打开按钮的读屏文字照旧带角色「角色：负责人」").toContain("角色：负责人");
  });

  it("期望第 2 条 反例：role=lead、名字不以「负责人：」开头（「首页项目卡」）时照旧显示「负责人」小标", () => {
    const { roleTags, rowAria } = renderRow("zh-CN", makeAgent("首页项目卡", "lead"), isSidebar);
    expect(roleTags, "照旧渲染角色小标").toHaveLength(1);
    expect((roleTags[0]?.textContent ?? "").trim()).toBe("负责人");
    expect(rowAria).toContain("角色：负责人");
  });

  it("期望第 2 条 反例：名字以别的角色开头（「验收：首页项目卡」）而 role=lead 时，照旧显示「负责人」小标", () => {
    const { roleTags } = renderRow("zh-CN", makeAgent("验收：首页项目卡", "lead"), isSidebar);
    expect(roleTags, "名字开头不是自己的角色，小标照留").toHaveLength(1);
    expect((roleTags[0]?.textContent ?? "").trim()).toBe("负责人");
  });

  it("期望第 2 条 + 第 3 条：role=researcher、名字「调研：竞品看板」时也不再另挂「调研」小标，读屏照旧读得到角色", () => {
    const { roleTags, rowAria, openAria } = renderRow("zh-CN", makeAgent("调研：竞品看板", "researcher"), isSidebar);
    expect(roleTags, "不渲染可见角色小标").toHaveLength(0);
    expect(rowAria).toContain("角色：调研");
    expect(openAria).toContain("角色：调研");
  });
});
