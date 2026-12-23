// @vitest-environment happy-dom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState, type ReactElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { BottomNavEntry } from "../bottom-nav/bottom-nav-entry.ts";
import { BoardListDrawer } from "./BoardListDrawer.tsx";
import { PhoneBottomBar } from "./PhoneBottomBar.tsx";

afterEach(cleanup);

const noop = (): void => undefined;

/** 没有三条杠的一页：底下是页面底栏，上面开着往右滑拉出来的列表。 */
function PageWithDrawer(props: { readonly activeEntry: BottomNavEntry | null; readonly onToggleLocale: () => void }): ReactElement {
  const [open, setOpen] = useState<boolean>(true);
  const nav = {
    locale: "zh-CN" as const, activeEntry: props.activeEntry, onToggleLocale: props.onToggleLocale,
    onOpenConversations: noop, onOpenIssues: noop, onOpenCi: noop, onOpenQuota: noop, onOpenDevices: noop,
  };
  return (
    <>
      <PhoneBottomBar {...nav} />
      <BoardListDrawer {...nav} open={open} onOpenChange={setOpen} waitingAgentCount={0} isDisconnected={false}>
        <p>list</p>
      </BoardListDrawer>
    </>
  );
}

function focusedOnPage(): string | null {
  const focused = document.activeElement;
  return focused instanceof HTMLElement && focused.closest(".board-phone-bar") !== null ? focused.dataset["testid"] ?? null : null;
}

it.each([
  ["issues", "issues-open-button"], ["ci", "more-open-button"], [null, "more-open-button"],
] as const)("正在看 %s 的页没有三条杠：列表按 Esc 收起后，焦点到页面底栏的 %s 上", async (activeEntry, expected) => {
  const user = userEvent.setup();
  render(<PageWithDrawer activeEntry={activeEntry} onToggleLocale={noop} />);
  await screen.findByTestId("mobile-drawer-content");
  await user.keyboard("{Escape}");
  await waitFor(() => { expect(screen.queryByTestId("mobile-drawer-content")).toBeNull(); });
  await waitFor(() => { expect(focusedOnPage()).toBe(expected); });
});

it("从列表底下的「更多」切换语言：只收起「更多」，列表还开着", async () => {
  const user = userEvent.setup();
  const onToggleLocale = vi.fn();
  render(<PageWithDrawer activeEntry="ci" onToggleLocale={onToggleLocale} />);
  const drawer = within(await screen.findByTestId("mobile-drawer-content"));
  await user.click(drawer.getByTestId("more-open-button"));
  await user.click(await screen.findByTestId("locale-toggle"));
  await waitFor(() => { expect(screen.queryByTestId("more-menu-popup")).toBeNull(); });
  expect(onToggleLocale).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId("mobile-drawer-content")).not.toBeNull();
});
