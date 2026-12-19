// @vitest-environment happy-dom
import {
  PlainTerminalSummarySchema,
  TerminalIdSchema,
  type PlainTerminalSummary,
  type TerminalScreenStreamEvent,
} from "@orca-board/contract";
import { cleanup, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { MobileDrawerContext } from "../../agents/shell/MobileDrawerContext.tsx";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import type { TerminalScreenStreamAdapter } from "./terminal-screen-stream.ts";
import { PlainTerminalDetailView } from "./TerminalScreenView.tsx";

afterEach(cleanup);

function makeIdleAdapter(): TerminalScreenStreamAdapter {
  return {
    watchScreen: (...[, options]) => {
      const iterable: AsyncIterable<TerminalScreenStreamEvent> = {
        [Symbol.asyncIterator](): AsyncIterator<TerminalScreenStreamEvent> {
          return {
            next(): Promise<IteratorResult<TerminalScreenStreamEvent>> {
              if (options.signal.aborted) return Promise.resolve({ done: true, value: undefined });
              return new Promise((resolve) => {
                options.signal.addEventListener("abort", () => {
                  resolve({ done: true, value: undefined });
                });
              });
            },
          };
        },
      };
      return Promise.resolve(iterable);
    },
  };
}

function makeTerminal(overrides: Readonly<Record<string, unknown>> = {}): PlainTerminalSummary {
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
    roleLabel: "worker",
    groupLabel: "team-a",
    ...overrides,
  });
}

function makeUnusedApiBundle() {
  return createBoardApiClient({
    baseUrl: window.location.origin,
    getToken: () => "tok-owner",
    fetch: () => Promise.reject(new Error("unexpected network fetch")),
  });
}

it("renders plain terminal header with project subtitle, hides command/role noise, and toggles pin from single-item menu", async () => {
  const user = userEvent.setup();
  const onTogglePin = vi.fn();
  const terminalId = TerminalIdSchema.parse("m1:t9");

  const { rerender } = render(
    <MobileDrawerContext value={{ hasOtherWaitingAgent: false, isDisconnected: false, onOpenDrawer: () => undefined }}>
      <PlainTerminalDetailView
        locale="zh-CN"
        apiBundle={makeUnusedApiBundle()}
        terminalScreenStreamAdapter={makeIdleAdapter()}
        terminalId={terminalId}
        terminal={makeTerminal()}
        projectName="u12-proj"
        onTogglePin={onTogglePin}
        onUnauthorized={vi.fn()}
        onVersionMismatch={vi.fn()}
      />
    </MobileDrawerContext>,
  );

  expect(screen.getByTestId("mobile-drawer-trigger")).toBeTruthy();
  expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("dev-shell");
  expect(screen.getByTestId("plain-terminal-header-meta").textContent).toBe("u12-proj·普通终端");
  expect(screen.getByTestId("terminal-live-screen").getAttribute("aria-readonly")).toBeNull();
  expect(screen.getByTestId("terminal-input-proxy")).toBeTruthy();
  expect(screen.getByTestId("terminal-key-bar")).toBeTruthy();

  const trigger = screen.getByTestId("plain-terminal-menu-trigger");
  expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
  await user.click(trigger);

  const items = await screen.findAllByRole("menuitem");
  expect(items.map((el) => el.textContent)).toEqual(["置顶"]);
  await user.click(screen.getByTestId("plain-terminal-menu-pin"));
  expect(onTogglePin).toHaveBeenCalledWith("m1:t9", true);

  rerender(
    <MobileDrawerContext value={null}>
      <PlainTerminalDetailView
        locale="en"
        apiBundle={makeUnusedApiBundle()}
        terminalScreenStreamAdapter={makeIdleAdapter()}
        terminalId={terminalId}
        terminal={makeTerminal({ pinnedAt: "2026-12-07T10:06:00.000Z" })}
        projectName={null}
        onTogglePin={onTogglePin}
        onUnauthorized={vi.fn()}
        onVersionMismatch={vi.fn()}
      />
    </MobileDrawerContext>,
  );

  expect(screen.queryByTestId("mobile-drawer-trigger")).toBeNull();
  expect(screen.getByTestId("plain-terminal-header-meta").textContent).toBe("Plain terminal");
  await user.click(screen.getByTestId("plain-terminal-menu-trigger"));
  const enItems = await screen.findAllByRole("menuitem");
  expect(enItems.map((el) => el.textContent)).toEqual(["Unpin"]);
  await user.click(screen.getByTestId("plain-terminal-menu-pin"));
  expect(onTogglePin).toHaveBeenLastCalledWith("m1:t9", false);
});

it("shows exited state and disables pin menu item without firing onTogglePin when terminal is null", async () => {
  const user = userEvent.setup();
  const onTogglePin = vi.fn();
  const terminalId = TerminalIdSchema.parse("m1:t9");

  render(
    <MobileDrawerContext value={null}>
      <PlainTerminalDetailView
        locale="zh-CN"
        apiBundle={makeUnusedApiBundle()}
        terminalScreenStreamAdapter={makeIdleAdapter()}
        terminalId={terminalId}
        terminal={null}
        projectName="u12-proj"
        onTogglePin={onTogglePin}
        onUnauthorized={vi.fn()}
        onVersionMismatch={vi.fn()}
      />
    </MobileDrawerContext>,
  );

  expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("m1:t9");
  expect(screen.getByTestId("terminal-ended-mark").textContent).toBe("这个终端已退出");

  await user.click(screen.getByTestId("plain-terminal-menu-trigger"));
  const pinItem = await screen.findByTestId("plain-terminal-menu-pin");
  expect(pinItem.textContent).toBe("置顶");
  expect(pinItem.getAttribute("aria-disabled")).toBe("true");

  await user.click(pinItem);
  pinItem.click();
  expect(onTogglePin).not.toHaveBeenCalled();
});
