// @vitest-environment happy-dom
// #1844 「等你定」页数据层单元测试（使用假接口）。
import type { ContractOutputs, WorkGroupInboxEntry } from "@orca-board/contract";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AskPageConnected } from "../../work-groups/AskPageConnected.tsx";
import type { AskPageApi } from "../../work-groups/use-ask-page.ts";

type ListAsksOutput = ContractOutputs["workGroups"]["listAsks"];
type AnswerWorkGroupOutput = ContractOutputs["workGroups"]["answer"];
type UndoAnswerOutput = ContractOutputs["workGroups"]["undoAnswer"];

const SERVER_NOW = "2026-12-25T10:00:00.000Z";
const GROUP_ID = "wg-1844-aaaaaa";
const PROJECT_ID = "repo:2222222222222222";

function makeEntry(overrides: Partial<WorkGroupInboxEntry> = {}): WorkGroupInboxEntry {
  return {
    id: "t1#1",
    seq: 1,
    time: "2026-12-25T09:50:00.000Z",
    from: "m1:t1",
    role: "lead",
    kind: "decide",
    summary: "请选择方案",
    links: [],
    read: false,
    ask: {
      question: "默认问题",
      options: ["方案 A", "方案 B"],
      recommendation: "方案 B",
      reason: "默认原因",
      ifUndecided: "等待确认",
      needs: "decide",
      optionEffects: [
        { costsMoney: false, sendsOut: false, irreversible: false },
        { costsMoney: false, sendsOut: false, irreversible: false },
      ],
      version: 1,
      since: "2026-12-25T09:50:00.000Z",
      fromLead: true,
      issueNumber: 1844,
      projectId: PROJECT_ID,
    },
    ...overrides,
  };
}

function makeListResponse(overrides: Partial<ListAsksOutput> = {}): ListAsksOutput {
  return {
    now: SERVER_NOW,
    items: [{ groupId: GROUP_ID, projectId: PROJECT_ID, entry: makeEntry() }],
    unreadable: [],
    ...overrides,
  };
}

function makeFakeMocks(overrides: Partial<AskPageApi> = {}) {
  const listAsks = vi.fn<AskPageApi["listAsks"]>(overrides.listAsks ?? (() => Promise.resolve(makeListResponse())));
  const answer = vi.fn<AskPageApi["answer"]>(
    overrides.answer
      ?? (() =>
        Promise.resolve({
          status: "pending",
          entry: makeEntry({
            pending: {
              text: "方案 B",
              by: { kind: "owner", terminalId: null },
              version: 1,
              acceptedAt: SERVER_NOW,
              sendAt: "2026-12-25T10:00:10.000Z",
              toLiaison: false,
            },
          }),
        })),
  );
  const undoAnswer = vi.fn<AskPageApi["undoAnswer"]>(
    overrides.undoAnswer
      ?? (() =>
        Promise.resolve({
          status: "undone",
          entry: makeEntry(),
        })),
  );
  const checkAnswer = vi.fn<AskPageApi["checkAnswer"]>(
    overrides.checkAnswer
      ?? (() =>
        Promise.resolve({
          entry: makeEntry({
            check: { askedAt: SERVER_NOW, notFoundAt: null, notFoundText: null },
          }),
        })),
  );
  const api: AskPageApi = { listAsks, answer, undoAnswer, checkAnswer };
  return { api, listAsks, answer, undoAnswer, checkAnswer };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("#1844 useAskPage / AskPageConnected 数据层测试", () => {
  it("收下后进入倒计时，点击撤回后回到原卡片且不丢失", async () => {
    const mocks = makeFakeMocks();
    render(
      <AskPageConnected
        locale="zh-CN"
        api={mocks.api}
        approvalsCount={0}
        onOpenApprovals={vi.fn()}
      />,
    );

    const btn = await screen.findByRole("button", { name: /方案 B/u });
    fireEvent.click(btn);

    await screen.findByTestId("ask-card-pending");
    expect(mocks.answer).toHaveBeenCalledTimes(1);
    expect(mocks.answer).toHaveBeenCalledWith({
      groupId: GROUP_ID,
      entryId: "t1#1",
      version: 1,
      text: "方案 B",
      undoable: true,
    });
    expect(screen.getByText(/10\s*秒后发送/u)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "撤回" }));
    await screen.findByTestId("ask-card");
    expect(mocks.undoAnswer).toHaveBeenCalledTimes(1);
    expect(mocks.undoAnswer).toHaveBeenCalledWith({ groupId: GROUP_ID, entryId: "t1#1" });
    expect(screen.queryByTestId("ask-card-pending")).toBeNull();
  });

  it("连点同一选项时只发一次请求", async () => {
    let resolveAnswer!: (value: AnswerWorkGroupOutput) => void;
    const answerPromise = new Promise<AnswerWorkGroupOutput>((resolve) => {
      resolveAnswer = resolve;
    });
    const mocks = makeFakeMocks({
      answer: () => answerPromise,
    });

    render(
      <AskPageConnected
        locale="zh-CN"
        api={mocks.api}
        approvalsCount={0}
        onOpenApprovals={vi.fn()}
      />,
    );

    const btn = await screen.findByRole("button", { name: /方案 B/u });
    fireEvent.click(btn);
    fireEvent.click(btn);
    expect(mocks.answer).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveAnswer({
        status: "pending",
        entry: makeEntry({
          pending: {
            text: "方案 B",
            by: { kind: "owner", terminalId: null },
            version: 1,
            acceptedAt: SERVER_NOW,
            sendAt: "2026-12-25T10:00:10.000Z",
            toLiaison: false,
          },
        }),
      });
      await Promise.resolve();
    });
    await screen.findByTestId("ask-card-pending");
  });

  it("回答时问题已更新（superseded），显示新问题和未送出提示", async () => {
    const updatedEntry = makeEntry({
      ask: {
        question: "更新后的问题",
        options: ["新 A", "新 B"],
        recommendation: "新 A",
        reason: "原因更新",
        needs: "decide",
        optionEffects: [
          { costsMoney: false, sendsOut: false, irreversible: false },
          { costsMoney: false, sendsOut: false, irreversible: false },
        ],
        version: 2,
        since: "2026-12-25T09:50:00.000Z",
        fromLead: true,
        issueNumber: 1844,
        projectId: PROJECT_ID,
      },
      unsent: { text: "方案 B", acceptedAt: SERVER_NOW, reason: "question_changed" },
    });
    const listAsks = vi
      .fn<AskPageApi["listAsks"]>()
      .mockResolvedValueOnce(makeListResponse())
      .mockResolvedValueOnce(
        makeListResponse({
          items: [{ groupId: GROUP_ID, projectId: PROJECT_ID, entry: updatedEntry }],
        }),
      );
    const mocks = makeFakeMocks({
      listAsks,
      answer: () => Promise.resolve({ status: "superseded", entry: updatedEntry }),
    });

    render(
      <AskPageConnected
        locale="zh-CN"
        api={mocks.api}
        approvalsCount={0}
        onOpenApprovals={vi.fn()}
      />,
    );

    const btn = await screen.findByRole("button", { name: /方案 B/u });
    fireEvent.click(btn);

    await screen.findByText("问题已更新");
    expect(screen.getByText("更新后的问题")).toBeTruthy();
    expect(screen.getByText(/回答「方案 B」未送出/u)).toBeTruthy();
  });

  it("取数失败时显示错误和重试按钮，不冒充空列表，点击重试可恢复", async () => {
    const listAsks = vi
      .fn<AskPageApi["listAsks"]>()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(makeListResponse());
    const mocks = makeFakeMocks({ listAsks });

    render(
      <AskPageConnected
        locale="zh-CN"
        api={mocks.api}
        approvalsCount={0}
        onOpenApprovals={vi.fn()}
      />,
    );

    await screen.findByRole("alert");
    expect(screen.queryByText("暂无等你定的事")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await screen.findByText("默认问题");
    expect(mocks.listAsks).toHaveBeenCalledTimes(2);
  });

  it("收到 inbox_changed 推送后自动刷新列表", async () => {
    let listener: (() => void) | undefined;
    const subscribeInbox = (cb: () => void): (() => void) => {
      listener = cb;
      return () => { listener = undefined; };
    };
    const listAsks = vi
      .fn<AskPageApi["listAsks"]>()
      .mockResolvedValueOnce(makeListResponse({ items: [] }))
      .mockResolvedValueOnce(makeListResponse());
    const mocks = makeFakeMocks({ listAsks });

    render(
      <AskPageConnected
        locale="zh-CN"
        api={mocks.api}
        subscribeInboxChanged={subscribeInbox}
        approvalsCount={0}
        onOpenApprovals={vi.fn()}
      />,
    );

    await screen.findByText("暂无等你定的事");
    expect(mocks.listAsks).toHaveBeenCalledTimes(1);

    act(() => { listener?.(); });
    await screen.findByText("默认问题");
    expect(mocks.listAsks).toHaveBeenCalledTimes(2);
  });

  it("转交对接带 toLiaison: true，动作失败不吞错", async () => {
    const unsentEntry = makeEntry({
      unsent: { text: "方案 A", acceptedAt: SERVER_NOW, reason: "nobody_left" },
    });
    const mocks = makeFakeMocks({
      listAsks: () =>
        Promise.resolve(
          makeListResponse({
            items: [{ groupId: GROUP_ID, projectId: PROJECT_ID, entry: unsentEntry }],
          }),
        ),
      undoAnswer: (): Promise<UndoAnswerOutput> => Promise.reject(new Error("undo failed")),
    });

    render(
      <AskPageConnected
        locale="zh-CN"
        api={mocks.api}
        approvalsCount={0}
        onOpenApprovals={vi.fn()}
      />,
    );

    const forwardBtn = await screen.findByRole("button", { name: "转交对接" });
    fireEvent.click(forwardBtn);
    await waitFor(() => {
      expect(mocks.answer).toHaveBeenCalledWith({
        groupId: GROUP_ID,
        entryId: "t1#1",
        version: 1,
        text: "方案 A",
        undoable: true,
        toLiaison: true,
      });
    });

    fireEvent.click(screen.getByRole("button", { name: "撤回" }));
    await screen.findByRole("alert");
  });
});
