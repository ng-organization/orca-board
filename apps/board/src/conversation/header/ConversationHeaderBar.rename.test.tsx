// @vitest-environment happy-dom
import { AgentSummarySchema, type AgentSummary } from "@orca-board/contract";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent, type UserEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { questionFocus } from "../../alerts/question-focus.ts";
import { ConversationHeaderBar } from "./ConversationHeaderBar.tsx";

function buildRenameTestAgent(customName: string): AgentSummary {
  return AgentSummarySchema.parse({
    id: "m1:t2",
    terminalId: "m1:t2",
    machineCode: "m1",
    machineLabel: null,
    projectId: "repo:1111111111111111",
    name: "claude-rename-target",
    customName,
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    provider: "claude_code",
    status: "idle",
    waitingKind: null,
    statusSince: "2026-12-07T10:05:00.000Z",
    activity: null,
    turnSeq: 1,
  });
}

function renderRenameBar(
  initialAgent: AgentSummary | null,
  onRenameAgent: (agent: AgentSummary, name: string) => Promise<void>,
) {
  const noop = (): void => undefined;
  const view = render(
    <ConversationHeaderBar
      locale="zh-CN"
      agent={initialAgent}
      manualTerminalMode={false}
      onToggleSessions={noop}
      onToggleTerminalMode={noop}
      onRenameAgent={onRenameAgent}
    />,
  );
  return {
    rerenderBar: (nextAgent: AgentSummary | null): void => {
      view.rerender(
        <ConversationHeaderBar
          locale="zh-CN"
          agent={nextAgent}
          manualTerminalMode={false}
          onToggleSessions={noop}
          onToggleTerminalMode={noop}
          onRenameAgent={onRenameAgent}
        />,
      );
    },
  };
}

async function openRenameFromMenu(user: UserEvent): Promise<HTMLInputElement> {
  await user.click(screen.getByTestId("conversation-menu-trigger"));
  await user.click(await screen.findByTestId("conversation-menu-rename"));
  return screen.findByTestId<HTMLInputElement>("conversation-rename-input");
}

afterEach(cleanup);

it("opens rename dialog from menu, guards IME composition, saves custom name, and restores default when empty", async () => {
  const user = userEvent.setup();
  const onRenameAgent = vi.fn<(agent: AgentSummary, name: string) => Promise<void>>(() => Promise.resolve());
  const agent = buildRenameTestAgent("旧名字");

  renderRenameBar(agent, onRenameAgent);
  const input = await openRenameFromMenu(user);
  expect(input.value).toBe("旧名字");

  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  expect(onRenameAgent).not.toHaveBeenCalled();

  await user.click(screen.getByTestId("conversation-rename-clear"));
  expect(input.value).toBe("");
  await user.click(screen.getByTestId("conversation-rename-save"));

  await waitFor(() => {
    expect(onRenameAgent).toHaveBeenCalledWith(agent, "");
  });
});

it("auto-closes open rename dialog when agent exits, including after an in-flight save finishes", async () => {
  const user = userEvent.setup();
  const pendingRejects: ((reason?: unknown) => void)[] = [];
  const onRenameAgent = vi.fn<(agent: AgentSummary, name: string) => Promise<void>>(
    () => new Promise<void>((...[, reject]) => { pendingRejects.push(reject); }),
  );
  const agent = buildRenameTestAgent("在跑的名字");
  const { rerenderBar } = renderRenameBar(agent, onRenameAgent);

  await openRenameFromMenu(user);
  expect(screen.getByTestId("conversation-rename-dialog")).toBeTruthy();

  rerenderBar(null);
  await waitFor(() => {
    expect(screen.queryByTestId("conversation-rename-dialog")).toBeNull();
  });

  rerenderBar(agent);
  await openRenameFromMenu(user);
  await user.click(screen.getByTestId("conversation-rename-save"));
  expect(screen.getByTestId<HTMLButtonElement>("conversation-rename-save").disabled).toBe(true);

  rerenderBar(null);
  pendingRejects[0]?.(new Error("agent exited during rename"));
  await waitFor(() => {
    expect(screen.queryByTestId("conversation-rename-dialog")).toBeNull();
  });
});

it("releases saving lock without unhandled rejection when onRenameAgent rejects and allows retry", async () => {
  const user = userEvent.setup();
  const unhandled: unknown[] = [];
  const handleUnhandled = (event: PromiseRejectionEvent): void => { unhandled.push(event.reason); };
  window.addEventListener("unhandledrejection", handleUnhandled);

  try {
    let rejectFirst: ((reason?: unknown) => void) | undefined;
    let callCount = 0;
    const onRenameAgent = vi.fn<(agent: AgentSummary, name: string) => Promise<void>>(() => {
      callCount += 1;
      return callCount === 1
        ? new Promise<void>((...[, reject]) => { rejectFirst = reject; })
        : Promise.resolve();
    });
    renderRenameBar(buildRenameTestAgent("初版"), onRenameAgent);

    const input = await openRenameFromMenu(user);
    const saveButton = screen.getByTestId<HTMLButtonElement>("conversation-rename-save");
    const cancelButton = screen.getByTestId<HTMLButtonElement>("conversation-rename-cancel");

    fireEvent.change(input, { target: { value: "重试新名" } });
    await user.click(saveButton);
    expect(saveButton.disabled).toBe(true);
    expect(cancelButton.disabled).toBe(true);
    expect(input.readOnly).toBe(true);

    rejectFirst?.(new Error("network failure"));
    await waitFor(() => { expect(saveButton.disabled).toBe(false); });
    expect(cancelButton.disabled).toBe(false);
    expect(input.readOnly).toBe(false);
    expect(input.value).toBe("重试新名");

    await user.click(saveButton);
    await waitFor(() => { expect(screen.queryByTestId("conversation-rename-dialog")).toBeNull(); });
    expect(onRenameAgent).toHaveBeenCalledTimes(2);
    expect(unhandled).toEqual([]);
  } finally {
    window.removeEventListener("unhandledrejection", handleUnhandled);
  }
});

it("ignores stale in-flight rename settlement after alert closes the dialog and owner reopens it", async () => {
  const user = userEvent.setup();
  const unhandled: unknown[] = [];
  const handleUnhandled = (event: PromiseRejectionEvent): void => { unhandled.push(event.reason); };
  window.addEventListener("unhandledrejection", handleUnhandled);

  try {
    const pending: { readonly resolve: () => void; readonly reject: (reason?: unknown) => void }[] = [];
    const onRenameAgent = vi.fn<(agent: AgentSummary, name: string) => Promise<void>>(
      () => new Promise<void>((resolve, reject) => { pending.push({ resolve, reject }); }),
    );
    const agent = buildRenameTestAgent("初版");
    renderRenameBar(agent, onRenameAgent);

    const firstInput = await openRenameFromMenu(user);
    fireEvent.change(firstInput, { target: { value: "第一次保存" } });
    await user.click(screen.getByTestId("conversation-rename-save"));
    expect(onRenameAgent).toHaveBeenCalledTimes(1);

    act(() => {
      questionFocus.followAlert({ agentId: agent.id, focus: "waiting", questionId: null });
    });
    await waitFor(() => { expect(screen.queryByTestId("conversation-rename-dialog")).toBeNull(); });

    const secondInput = await openRenameFromMenu(user);
    expect(secondInput.value).toBe("初版");
    fireEvent.change(secondInput, { target: { value: "重开未提交" } });

    await act(async () => {
      pending[0]?.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByTestId("conversation-rename-dialog")).not.toBeNull();
    expect(screen.getByTestId<HTMLInputElement>("conversation-rename-input").value).toBe("重开未提交");

    await user.click(screen.getByTestId("conversation-rename-save"));
    expect(onRenameAgent).toHaveBeenCalledTimes(2);

    act(() => {
      questionFocus.followAlert({ agentId: agent.id, focus: "waiting", questionId: null });
    });
    await waitFor(() => { expect(screen.queryByTestId("conversation-rename-dialog")).toBeNull(); });

    const thirdInput = await openRenameFromMenu(user);
    fireEvent.change(thirdInput, { target: { value: "第三次提交" } });
    await user.click(screen.getByTestId("conversation-rename-save"));
    expect(onRenameAgent).toHaveBeenCalledTimes(3);

    await act(async () => {
      pending[1]?.reject(new Error("stale failure"));
      await Promise.resolve();
    });
    expect(screen.queryByTestId("conversation-rename-dialog")).not.toBeNull();
    expect(screen.getByTestId<HTMLButtonElement>("conversation-rename-save").disabled).toBe(true);
    expect(screen.getByTestId<HTMLInputElement>("conversation-rename-input").readOnly).toBe(true);
    fireEvent.keyDown(screen.getByTestId("conversation-rename-input"), { key: "Enter" });
    expect(onRenameAgent).toHaveBeenCalledTimes(3);

    await act(async () => {
      pending[2]?.resolve();
      await Promise.resolve();
    });
    await waitFor(() => { expect(screen.queryByTestId("conversation-rename-dialog")).toBeNull(); });
    expect(unhandled).toEqual([]);
  } finally {
    window.removeEventListener("unhandledrejection", handleUnhandled);
  }
});
