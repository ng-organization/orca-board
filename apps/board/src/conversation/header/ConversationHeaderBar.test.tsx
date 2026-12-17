// @vitest-environment happy-dom
import { AgentSummarySchema, type AgentSummary, type TerminalId } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { MobileDrawerContext } from "../../agents/shell/MobileDrawerContext.tsx";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { ConversationHeaderBar } from "./ConversationHeaderBar.tsx";

function makeAgent(overrides: Readonly<Record<string, unknown>> = {}): AgentSummary {
  return AgentSummarySchema.parse({
    id: "m1:t1",
    terminalId: "m1:t1",
    machineCode: "m1",
    machineLabel: null,
    projectId: "repo:1111111111111111",
    name: "claude-liaison",
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    provider: "claude_code",
    status: "working",
    waitingKind: null,
    statusSince: "2026-12-07T10:05:00.000Z",
    activity: null,
    turnSeq: 1,
    ...overrides,
  });
}

function renderHeader(params: {
  readonly locale?: Locale;
  readonly agent: AgentSummary | null;
  readonly isDisconnected?: boolean;
  readonly manualTerminalMode?: boolean;
  readonly withMobileDrawer?: boolean;
  readonly onToggleSessions?: () => void;
  readonly onToggleTerminalMode?: () => void;
  readonly onTogglePin?: (terminalId: TerminalId, nextPinned: boolean) => void;
  readonly onRenameAgent?: (agent: AgentSummary, name: string) => Promise<void>;
}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-test",
    fetch: () => Promise.resolve(new Response("{}", { status: 200 })),
  });
  const drawerCtx =
    params.withMobileDrawer === true
      ? { hasOtherWaitingAgent: true, isDisconnected: params.isDisconnected === true, onOpenDrawer: () => undefined }
      : null;

  return render(
    <QueryClientProvider client={queryClient}>
      <MobileDrawerContext value={drawerCtx}>
        <ConversationHeaderBar
          locale={params.locale ?? "zh-CN"}
          apiBundle={apiBundle}
          agent={params.agent}
          isDisconnected={params.isDisconnected === true}
          sessionSwitchBus={new EventTarget()}
          manualTerminalMode={params.manualTerminalMode === true}
          onToggleSessions={params.onToggleSessions ?? (() => undefined)}
          onToggleTerminalMode={params.onToggleTerminalMode ?? (() => undefined)}
          {...(params.onTogglePin !== undefined ? { onTogglePin: params.onTogglePin } : {})}
          {...(params.onRenameAgent !== undefined ? { onRenameAgent: params.onRenameAgent } : {})}
          onUnauthorized={() => undefined}
          onVersionMismatch={() => undefined}
        />
      </MobileDrawerContext>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
});

it("renders three-part subtitle with localized role and omits role separator when role is absent", () => {
  const withRole = makeAgent({ roleLabel: "liaison", status: "working" });
  const { unmount } = renderHeader({ locale: "zh-CN", agent: withRole, withMobileDrawer: true });

  expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("claude-liaison");
  expect(screen.getByTestId("mobile-drawer-trigger")).toBeTruthy();
  expect(screen.getByTestId("conversation-header-meta").textContent).toBe("对接·Claude Code·处理中");
  expect(screen.queryByTestId("sessions-toggle-button")).toBeNull();
  expect(screen.queryByTestId("toggle-terminal-screen-button")).toBeNull();
  unmount();

  const withoutRole = makeAgent({ roleLabel: null, provider: "agy", status: "idle" });
  renderHeader({ locale: "en", agent: withoutRole, withMobileDrawer: false });
  expect(screen.queryByTestId("mobile-drawer-trigger")).toBeNull();
  expect(screen.getByTestId("conversation-header-meta").textContent).toBe("agy·Done");
});

it("collapses all three waiting sub-states to visible single word while keeping full aria-label/title and semantic colors", () => {
  const waitingKinds = [
    { kind: "approval", zhFull: "等你 · 要批准", enFull: "Waiting · Approval" },
    { kind: "answer", zhFull: "等你 · 要回答", enFull: "Waiting · Answer" },
    { kind: "login", zhFull: "等你 · 要登录", enFull: "Waiting · Login" },
  ] as const;

  for (const item of waitingKinds) {
    const agent = makeAgent({ status: "waiting", waitingKind: item.kind });
    const { unmount } = renderHeader({ locale: "zh-CN", agent });
    const group = screen.getByRole("group", { name: item.zhFull });
    expect(group.textContent).toBe("等你");
    expect(group.getAttribute("title")).toBe(item.zhFull);
    expect(group.classList.contains("text-status-waiting-fg")).toBe(true);
    unmount();

    const enRender = renderHeader({ locale: "en", agent });
    const enGroup = screen.getByRole("group", { name: item.enFull });
    expect(enGroup.textContent).toBe("Waiting");
    expect(enGroup.getAttribute("title")).toBe(item.enFull);
    enRender.unmount();
  }

  const errRender = renderHeader({ agent: makeAgent({ status: "error", waitingKind: null }) });
  expect(screen.getByRole("group", { name: "出错" }).classList.contains("text-status-error-fg")).toBe(true);
  errRender.unmount();

  const replyRender = renderHeader({ agent: makeAgent({ status: "new_reply", waitingKind: null }) });
  expect(screen.getByRole("group", { name: "待查看" }).classList.contains("text-text-muted")).toBe(true);
  replyRender.unmount();
});

it("triggers terminal, sessions, and pin/unpin actions from the overflow menu", async () => {
  const user = userEvent.setup();
  const onToggleTerminalMode = vi.fn();
  const onToggleSessions = vi.fn();
  const onTogglePin = vi.fn();

  const { unmount } = renderHeader({
    agent: makeAgent(),
    onToggleTerminalMode,
    onToggleSessions,
    onTogglePin,
  });

  const trigger = screen.getByTestId("conversation-menu-trigger");
  expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
  await user.click(trigger);

  const items = await screen.findAllByRole("menuitem");
  expect(items.map((el) => el.textContent)).toEqual(["终端画面", "之前的对话", "钉住", "改名"]);
  await user.click(screen.getByTestId("conversation-menu-pin"));
  expect(onTogglePin).toHaveBeenCalledWith("m1:t1", true);
  unmount();

  renderHeader({
    locale: "en",
    agent: makeAgent({ pinnedAt: "2026-12-07T10:06:00.000Z" }),
    manualTerminalMode: true,
    onToggleTerminalMode,
    onToggleSessions,
    onTogglePin,
  });
  await user.click(screen.getByTestId("conversation-menu-trigger"));
  const pinnedItems = await screen.findAllByRole("menuitem");
  expect(pinnedItems.map((el) => el.textContent)).toEqual([
    "Back to conversation",
    "Previous conversations",
    "Unpin",
    "Rename",
  ]);
  await user.click(screen.getByTestId("conversation-menu-terminal"));
  expect(onToggleTerminalMode).toHaveBeenCalledTimes(1);
});

it("opens rename dialog from menu, guards IME composition, saves custom name, and restores default when empty", async () => {
  const user = userEvent.setup();
  const onRenameAgent = vi.fn<(agent: AgentSummary, name: string) => Promise<void>>(() => Promise.resolve());
  const agent = makeAgent({ customName: "旧名字" });

  renderHeader({
    agent,
    onRenameAgent,
  });

  await user.click(screen.getByTestId("conversation-menu-trigger"));
  await user.click(await screen.findByTestId("conversation-menu-rename"));

  const input = await screen.findByTestId("conversation-rename-input");
  expect(input instanceof HTMLInputElement && input.value).toBe("旧名字");

  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  expect(onRenameAgent).not.toHaveBeenCalled();

  await user.click(screen.getByTestId("conversation-rename-clear"));
  expect(input instanceof HTMLInputElement && input.value).toBe("");
  await user.click(screen.getByTestId("conversation-rename-save"));

  await waitFor(() => {
    expect(onRenameAgent).toHaveBeenCalledWith(agent, "");
  });
});
