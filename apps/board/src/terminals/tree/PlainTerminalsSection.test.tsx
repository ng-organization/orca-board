// @vitest-environment happy-dom
import { PlainTerminalSummarySchema, type PlainTerminalSummary } from "@orca-board/contract";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PlainTerminalRow } from "./PlainTerminalsSection.tsx";

afterEach(cleanup);

function makePlainTerminal(overrides: Readonly<Record<string, unknown>> = {}): PlainTerminalSummary {
  return PlainTerminalSummarySchema.parse({
    id: "m1:t9",
    machineCode: "m1",
    machineLabel: null,
    projectId: "repo:1111111111111111",
    name: "dev-shell",
    title: "dev-shell",
    command: "zsh",
    startedAt: "2026-12-07T10:05:00.000Z",
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    ...overrides,
  });
}

it("omits read-only text from plain terminal sidebar row tooltip and accessible name in zh-CN and en", () => {
  const { rerender } = render(
    <ul>
      <PlainTerminalRow
        locale="zh-CN"
        terminal={makePlainTerminal()}
        isSidebar
        selected={false}
        onSelect={vi.fn()}
      />
    </ul>,
  );
  const zhRow = screen.getByTestId("plain-terminal-row-m1:t9");
  const zhContainer = zhRow.querySelector(".agent-row-container");
  const zhButton = zhRow.querySelector("button.plain-terminal-row");
  expect(zhRow.getAttribute("aria-label")).toBe("dev-shell，普通终端");
  expect(zhContainer?.getAttribute("title")).toBe("普通终端");
  expect(zhButton?.getAttribute("title")).toBe("普通终端");

  rerender(
    <ul>
      <PlainTerminalRow
        locale="en"
        terminal={makePlainTerminal({ roleLabel: "worker", groupLabel: "team-a" })}
        isSidebar={false}
        selected={false}
        onSelect={vi.fn()}
      />
    </ul>,
  );
  const enRow = screen.getByTestId("plain-terminal-row-m1:t9");
  const enContainer = enRow.querySelector(".agent-row-container");
  const enButton = enRow.querySelector("button.plain-terminal-row");
  expect(enRow.getAttribute("aria-label")).not.toMatch(/read-only/iu);
  expect(enContainer?.getAttribute("title")).not.toMatch(/read-only/iu);
  expect(enButton?.getAttribute("title")).not.toMatch(/read-only/iu);
  expect(enRow.getAttribute("aria-label")).toBe("dev-shell, Plain terminal (Role: Worker, Group: team-a)");
  expect(enContainer?.getAttribute("title")).toBe("Plain terminal · Role: Worker, Group: team-a");
});

it("hides duplicate role tag when plain terminal name starts with the role prefix in zh-CN and en while preserving aria-label", () => {
  const { rerender } = render(
    <ul>
      <PlainTerminalRow
        locale="zh-CN"
        terminal={makePlainTerminal({ name: "负责人：首页项目卡", roleLabel: "lead" })}
        isSidebar
        selected={false}
        onSelect={vi.fn()}
      />
    </ul>,
  );
  const zhRow = screen.getByTestId("plain-terminal-row-m1:t9");
  expect(zhRow.querySelectorAll('[data-label-key="role"]')).toHaveLength(0);
  expect(zhRow.getAttribute("aria-label")).toContain("角色：负责人");
  expect(zhRow.querySelector("button.plain-terminal-row")?.getAttribute("aria-label")).toContain("角色：负责人");

  rerender(
    <ul>
      <PlainTerminalRow
        locale="en"
        terminal={makePlainTerminal({ name: "负责人：首页项目卡", roleLabel: "lead" })}
        isSidebar
        selected={false}
        onSelect={vi.fn()}
      />
    </ul>,
  );
  const enRow = screen.getByTestId("plain-terminal-row-m1:t9");
  expect(enRow.querySelectorAll('[data-label-key="role"]')).toHaveLength(0);
  expect(enRow.getAttribute("aria-label")).toContain("Role: Lead");
  expect(enRow.querySelector("button.plain-terminal-row")?.getAttribute("aria-label")).toContain("Role: Lead");

  rerender(
    <ul>
      <PlainTerminalRow
        locale="en"
        terminal={makePlainTerminal({ name: "dev-shell", roleLabel: "lead" })}
        isSidebar
        selected={false}
        onSelect={vi.fn()}
      />
    </ul>,
  );
  const unprefixedRow = screen.getByTestId("plain-terminal-row-m1:t9");
  expect(unprefixedRow.querySelectorAll('[data-label-key="role"]')).toHaveLength(1);
});
