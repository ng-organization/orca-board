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

const AGENT_ID = AgentIdSchema.parse("m1:t2");
const NOW_MS = Date.parse("2026-12-09T10:10:00.000Z");

function makeAgent(name: string, roleLabel: string | null): AgentSummary {
  return AgentSummarySchema.parse({
    id: AGENT_ID,
    terminalId: "m1:t2",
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

function renderAgentRow(locale: Locale, agent: AgentSummary, isSidebar: boolean) {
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
    roleTags: row.querySelectorAll('[data-label-key="role"]'),
    rowAria: row.getAttribute("aria-label") ?? "",
    openAria: screen.getByTestId(`agent-open-${AGENT_ID}`).getAttribute("aria-label") ?? "",
  };
}

describe("AgentRow role prefix hiding across locales", () => {
  it("hides role tag in English UI when name starts with Chinese role prefix and preserves English aria-label", () => {
    const { roleTags, rowAria, openAria } = renderAgentRow("en", makeAgent("负责人：首页项目卡", "lead"), true);
    expect(roleTags).toHaveLength(0);
    expect(rowAria).toContain("Role: Lead");
    expect(openAria).toContain("Role: Lead");
  });

  it("hides role tag in English UI when name starts with English role prefix and preserves English aria-label", () => {
    const { roleTags, rowAria, openAria } = renderAgentRow("en", makeAgent("Lead：Home cards", "lead"), false);
    expect(roleTags).toHaveLength(0);
    expect(rowAria).toContain("Role: Lead");
    expect(openAria).toContain("Role: Lead");
  });

  it("hides role tag in English UI for side role and dotted worker role with Chinese prefix", () => {
    const researcher = renderAgentRow("en", makeAgent("调研：竞品看板", "researcher"), true);
    expect(researcher.roleTags).toHaveLength(0);
    expect(researcher.rowAria).toContain("Researcher");
    cleanup();

    const worker = renderAgentRow("en", makeAgent("工人：修复登录", "worker.simple"), true);
    expect(worker.roleTags).toHaveLength(0);
    expect(worker.rowAria).toContain("Worker");
  });

  it("keeps role tag in English UI when prefix belongs to a different role", () => {
    const { roleTags, rowAria } = renderAgentRow("en", makeAgent("验收：首页项目卡", "lead"), true);
    expect(roleTags).toHaveLength(1);
    expect((roleTags[0]?.textContent ?? "").trim()).toBe("Lead");
    expect(rowAria).toContain("Role: Lead");
  });

  it("hides role tag in Chinese UI when name starts with Chinese role prefix and keeps aria-label", () => {
    const { roleTags, rowAria, openAria } = renderAgentRow("zh-CN", makeAgent("负责人：首页项目卡", "lead"), true);
    expect(roleTags).toHaveLength(0);
    expect(rowAria).toContain("角色：负责人");
    expect(openAria).toContain("角色：负责人");
  });
});
