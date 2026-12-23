// @vitest-environment happy-dom
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { BoardApp } from "../../BoardApp.tsx";
import { PROJECT_A, sidebarSection, spec, teamBoardProps, waitForSidebar } from "./team-tree-test-fixture.ts";

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
});

it("标准3 左栏展开普通终端后，中文名的那一行显示中文名，没有中文标签的那一行显示原名", async () => {
  const user = userEvent.setup();
  render(<BoardApp {...teamBoardProps([
    spec("NAMED", "m1:t30", { ai: false, name: "工人：统一卡住判定引擎" }),
    spec("PLAIN", "m1:t31", { ai: false, name: "dev-shell" }),
  ]).props} />);
  await waitForSidebar();
  const section = within(sidebarSection(PROJECT_A));
  expect(section.queryByText("工人：统一卡住判定引擎"), "默认收起").toBeNull();

  await user.click(section.getByTestId(`plain-terminals-toggle-${PROJECT_A}`));

  for (const [id, name] of [["m1:t30", "工人：统一卡住判定引擎"], ["m1:t31", "dev-shell"]] as const) {
    const row = section.getByTestId(`plain-terminal-row-${id}`);
    expect(within(row).getByText(name)).toBeTruthy();
    expect(within(row).getByRole("button", { name: `查看终端 ${name} 的画面` })).toBeTruthy();
  }
  expect(screen.getAllByText("工人：统一卡住判定引擎")).toHaveLength(1);
});
