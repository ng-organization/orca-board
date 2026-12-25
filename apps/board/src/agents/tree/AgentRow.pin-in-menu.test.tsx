// @vitest-environment happy-dom
// 手机（宽度不到 768px）置顶只从对话页（和普通终端页）右上角「⋯」里点：左栏每行没有图钉按钮，置顶的名字旁边留小图钉标记。
// 电脑一点不变：每行的图钉按钮照留，「⋯」里也有。
// 点了以后真的排到最上面、能取消，在 apps/server/src/board-sidebar-compact-rows.e2e.test.ts 里走。
import type { TerminalScreenStreamEvent } from "@orca-board/contract";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { BoardApp } from "../../BoardApp.tsx";
import { IDS, PROJECT_A, spec, teamBoardProps } from "../../testing/agents-tree/team-tree-test-fixture.ts";
import type { TerminalScreenStreamAdapter } from "../../terminals/screen/terminal-screen-stream.ts";
import { setViewport } from "../../testing/board-alerts/board-alerts-render-test-fixture.tsx";
import { tapWithFinger } from "../../testing/board-shell/foreground-version-update-test-fixture.tsx";
import { QueueStream } from "../../testing/conversation/board-conversation-test-fixture.ts";

const SHELL_ID = "m1:t30";
const PINNED_SHELL_ID = "m1:t31";
const PINNED_AT = "2026-12-10T10:01:00.000Z";
const SPECS = [
  spec("S", IDS.S, { name: "置顶的 AI", pinnedAt: PINNED_AT }),
  spec("Q", IDS.Q, { name: "没置顶的 AI" }),
  spec("P", SHELL_ID, { ai: false, name: "没置顶的终端" }),
  spec("P2", PINNED_SHELL_ID, { ai: false, name: "置顶的终端", pinnedAt: "2026-12-10T10:02:00.000Z" }),
];

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
  globalThis.sessionStorage.clear();
});

type Press = (el: HTMLElement) => Promise<void> | void;
const mouse: Press = (el) => userEvent.setup().click(el);

/** 打开看板（有置顶的会自动点开它），手机再拉出抽屉，展开普通终端，返回左栏。 */
async function openList(width: number, press: Press): Promise<HTMLElement> {
  setViewport(width, 844);
  const screenStream = new QueueStream<TerminalScreenStreamEvent>();
  const terminalScreenStreamAdapter: TerminalScreenStreamAdapter = { watchScreen: (...args) => Promise.resolve(screenStream.toIterable(args[1].signal)) };
  render(<BoardApp {...teamBoardProps(SPECS).props} terminalScreenStreamAdapter={terminalScreenStreamAdapter} />);
  await screen.findByTestId("conversation-view");
  const isPhone = width < 768;
  if (isPhone) await press(screen.getByTestId("mobile-drawer-trigger"));
  const list = isPhone ? within(await screen.findByTestId("mobile-drawer-content")).getByTestId("project-list") : await screen.findByTestId("sidebar-project-list");
  await press(await within(list).findByTestId(`plain-terminals-toggle-${PROJECT_A}`));
  await within(list).findByTestId(`plain-terminal-row-${SHELL_ID}`);
  return list;
}

const ALL_BUTTONS = ["取消置顶", "置顶", "置顶", "取消置顶"] as const;

describe.each([["手机 390px 手指，行上没有图钉按钮", 390, tapWithFinger, []], ["电脑 1280px 鼠标，行上的图钉按钮照留", 1280, mouse, ALL_BUTTONS]] as const)("%s", (...[, width, press, pinButtons]) => {
  it("左栏的 AI 和普通终端两种都算，置顶的名字旁边留标记", async () => {
    const list = await openList(width, press);
    const rows = [`agent-row-${IDS.S}`, `agent-row-${IDS.Q}`, `plain-terminal-row-${SHELL_ID}`, `plain-terminal-row-${PINNED_SHELL_ID}`].map((id) => within(list).getByTestId(id));
    expect.soft(rows.map((row) => row.querySelector("[data-pin-icon]") !== null), "名字旁边的图钉标记").toEqual([true, false, false, true]);
    expect(rows.flatMap((row) => within(row).queryAllByRole("button", { name: /置顶/u }).filter((b) => /^(?:取消)?置顶/u.test(b.getAttribute("aria-label") ?? "")).map((b) => b.getAttribute("title"))), "行上的图钉按钮").toEqual(pinButtons);
  });

  it("对话页和普通终端页的「⋯」里有置顶：已置顶的写「取消置顶」，没置顶的写「置顶」", async () => {
    const list = await openList(width, press);
    await press(within(list).getByRole("button", { name: "查看终端 没置顶的终端 的画面" }));
    await press(await screen.findByTestId("plain-terminal-menu-trigger"));
    await waitFor(() => { expect(screen.getByTestId("plain-terminal-menu-pin").textContent).toBe("置顶"); });
    cleanup();
    globalThis.sessionStorage.clear();

    await openList(width, press);
    await press(screen.getByTestId("conversation-menu-trigger"));
    await waitFor(() => { expect(screen.getByTestId("conversation-menu-pin").textContent).toBe("取消置顶"); });
  });
});
