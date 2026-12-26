// @vitest-environment happy-dom
import type { ContractOutputs, WorkGroupInboxEntry } from "@orca-board/contract";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BoardConnectionState } from "../../agents/state/board-store.ts";
import { AskPageConnected } from "../../work-groups/AskPageConnected.tsx";
import { useAskPage, type AskPageApi } from "../../work-groups/use-ask-page.ts";

type ListAsksOutput = ContractOutputs["workGroups"]["listAsks"];
type InboxPending = NonNullable<WorkGroupInboxEntry["pending"]>;

const SERVER_NOW = "2026-12-25T10:00:00.000Z";
const GROUP_ID = "wg-2093-aaaaaa";
const PROJECT_ID = "repo:2222222222222222";
const PENDING_STORAGE_KEY = "orca_board_ask_pending_v1";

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
      issueNumber: 2093,
      projectId: PROJECT_ID,
    },
    ...overrides,
  };
}

function makePending(text: string, acceptedAt = SERVER_NOW, sendAt = "2026-12-25T10:00:10.000Z"): InboxPending {
  return {
    text,
    by: { kind: "owner", terminalId: null },
    version: 1,
    acceptedAt,
    sendAt,
    toLiaison: false,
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

function makeApi(overrides: Partial<AskPageApi> = {}): AskPageApi {
  return {
    listAsks: vi.fn<AskPageApi["listAsks"]>(overrides.listAsks ?? (() => Promise.resolve(makeListResponse()))),
    answer: vi.fn<AskPageApi["answer"]>(
      overrides.answer ?? ((input) => Promise.resolve({ status: "pending", entry: makeEntry({ pending: makePending(input.text) }) })),
    ),
    undoAnswer: vi.fn<AskPageApi["undoAnswer"]>(
      overrides.undoAnswer ?? (() => Promise.resolve({ status: "undone", entry: makeEntry() })),
    ),
    checkAnswer: vi.fn<AskPageApi["checkAnswer"]>(
      overrides.checkAnswer ?? (() => Promise.resolve({ entry: makeEntry() })),
    ),
  };
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.useRealTimers();
});

describe("#2093 验收打回：断网重连、并发改答与本地残留边界", () => {
  it("设备甲断网未关页，乙撤回改答 B 并送出后，甲重连刷新不得把已送达写成旧答案 A", async () => {
    const listAsks = vi
      .fn<AskPageApi["listAsks"]>()
      .mockResolvedValueOnce(makeListResponse())
      .mockResolvedValueOnce(
        makeListResponse({
          now: "2026-12-25T10:00:15.000Z",
          items: [],
        }),
      );
    const api = makeApi({ listAsks });

    const renderWithState = (connectionState: BoardConnectionState) => (
      <AskPageConnected
        locale="zh-CN"
        api={api}
        connectionState={connectionState}
        approvalsCount={0}
        onOpenApprovals={vi.fn()}
      />
    );

    const view = render(renderWithState("connected"));
    fireEvent.click(await screen.findByRole("button", { name: /方案 A/u }));
    await screen.findByTestId("ask-card-pending");

    view.rerender(renderWithState("offline"));
    view.rerender(renderWithState("connected"));

    await waitFor(() => {
      expect(listAsks).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(screen.queryByTestId("ask-card-pending")).toBeNull();
    });

    const delivered = screen.queryByTestId("ask-card-delivered");
    expect(delivered?.textContent ?? "").not.toContain("方案 A");
  });

  it("本地已有 pending 时 answer 返回 already_answered，已送达文本应取后台真送出的 B 而不是本地旧答案 A", async () => {
    let resolveSecondList!: (value: ListAsksOutput) => void;
    const secondList = new Promise<ListAsksOutput>((resolve) => {
      resolveSecondList = resolve;
    });
    const listAsks = vi
      .fn<AskPageApi["listAsks"]>()
      .mockResolvedValueOnce(makeListResponse())
      .mockReturnValueOnce(secondList);
    const api = makeApi({
      listAsks,
      answer: vi
        .fn<AskPageApi["answer"]>()
        .mockResolvedValueOnce({
          status: "pending",
          entry: makeEntry({ pending: makePending("方案 A") }),
        })
        .mockResolvedValueOnce({
          status: "already_answered",
          entry: makeEntry({
            answer: {
              at: "2026-12-25T10:00:13.000Z",
              by: { kind: "owner", terminalId: null },
              text: "方案 B",
              via: "sent",
              deliveredTo: "m1:t1",
            },
          }),
        }),
    });

    const { result } = renderHook(() => useAskPage({ api }));
    await waitFor(() => {
      expect(result.current.loadStatus).toBe("ready");
    });

    await act(async () => {
      await result.current.answer({ groupId: GROUP_ID, entryId: "t1#1", version: 1, text: "方案 A" });
    });
    await act(async () => {
      await result.current.answer({ groupId: GROUP_ID, entryId: "t1#1", version: 1, text: "方案 A" });
    });
    await act(async () => {
      resolveSecondList(makeListResponse({ now: "2026-12-25T10:00:15.000Z", items: [] }));
      await Promise.resolve();
    });

    const deliveredItem = result.current.items.find((item) => item.entryId === "t1#1");
    expect(deliveredItem?.delivered?.text).toBe("方案 B");
  });

  it("重开时后台仍是乙改答的新 pending（推迟了 sendAt），在新 sendAt 之前消失不得按旧 sendAt 误判为已送达", async () => {
    let inboxListener: (() => void) | undefined;
    const listAsks = vi
      .fn<AskPageApi["listAsks"]>()
      .mockResolvedValueOnce(makeListResponse())
      .mockResolvedValueOnce(
        makeListResponse({
          now: "2026-12-25T10:00:06.000Z",
          items: [
            {
              groupId: GROUP_ID,
              projectId: PROJECT_ID,
              entry: makeEntry({
                pending: makePending("方案 B", "2026-12-25T10:00:05.000Z", "2026-12-25T10:00:15.000Z"),
              }),
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        makeListResponse({
          now: "2026-12-25T10:00:12.000Z",
          items: [],
        }),
      );
    const api = makeApi({ listAsks });

    const firstRender = render(
      <AskPageConnected
        locale="zh-CN"
        api={api}
        approvalsCount={0}
        onOpenApprovals={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: /方案 A/u }));
    await screen.findByTestId("ask-card-pending");
    firstRender.unmount();

    render(
      <AskPageConnected
        locale="zh-CN"
        api={api}
        subscribeInboxChanged={(cb) => {
          inboxListener = cb;
          return () => {
            inboxListener = undefined;
          };
        }}
        approvalsCount={0}
        onOpenApprovals={vi.fn()}
      />,
    );

    const pendingRow = await screen.findByTestId("ask-card-pending");
    expect(pendingRow.textContent).toContain("方案 B");

    act(() => {
      inboxListener?.();
    });
    await waitFor(() => {
      expect(listAsks).toHaveBeenCalledTimes(3);
    });
    await waitFor(() => {
      expect(screen.queryByTestId("ask-card-pending")).toBeNull();
    });
    expect(screen.queryByTestId("ask-card-delivered")).toBeNull();
  });

  it("本机存储残留损坏数据或带旧答案字段的旧记录时，重开页面会清掉旧答案且不再保留", async () => {
    window.localStorage.setItem(
      PENDING_STORAGE_KEY,
      JSON.stringify({
        [`${GROUP_ID}:t1#1`]: {
          groupId: GROUP_ID,
          entryId: "t1#1",
          sendAtMs: Date.parse("2026-12-25T10:00:10.000Z"),
          text: "方案 A",
        },
      }),
    );
    const api = makeApi({
      listAsks: () =>
        Promise.resolve(
          makeListResponse({
            now: "2026-12-25T10:00:06.000Z",
            items: [
              {
                groupId: GROUP_ID,
                projectId: PROJECT_ID,
                entry: makeEntry({
                  pending: makePending("方案 B", "2026-12-25T10:00:05.000Z", "2026-12-25T10:00:15.000Z"),
                }),
              },
            ],
          }),
        ),
    });

    render(
      <AskPageConnected
        locale="zh-CN"
        api={api}
        approvalsCount={0}
        onOpenApprovals={vi.fn()}
      />,
    );

    await screen.findByTestId("ask-card-pending");
    expect(window.localStorage.getItem(PENDING_STORAGE_KEY) ?? "").not.toContain("方案 A");
  });

  it("本机存储为损坏 JSON 字符串时，重开页面会清掉坏键", async () => {
    window.localStorage.setItem(PENDING_STORAGE_KEY, "{corrupted-方案 A");
    const api = makeApi({
      listAsks: () => Promise.resolve(makeListResponse({ items: [] })),
    });

    render(
      <AskPageConnected
        locale="zh-CN"
        api={api}
        approvalsCount={0}
        onOpenApprovals={vi.fn()}
      />,
    );

    await screen.findByText("暂无等你定的事");
    expect(window.localStorage.getItem(PENDING_STORAGE_KEY)).toBeNull();
  });
});
