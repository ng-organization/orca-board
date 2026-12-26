// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode, useState, type ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AskPage, type AskPageProps } from "../../work-groups/AskPage.tsx";

interface OptionEffect {
  readonly costsMoney: boolean;
  readonly sendsOut: boolean;
  readonly irreversible: boolean;
}

interface AskItemView {
  readonly groupId: string;
  readonly entryId: string;
  readonly version: number;
  readonly from: string;
  readonly question: string;
  readonly options: readonly string[];
  readonly recommendation: string;
  readonly ifUndecided?: string;
  readonly needs: "decide" | "act";
  readonly steps?: readonly string[];
  readonly device?: "phone" | "computer" | "any";
  readonly optionEffects?: readonly (OptionEffect | null)[];
  readonly since: string;
  readonly pending?: { readonly text: string; readonly sendAt: string; readonly version: number };
  readonly delivered?: { readonly text: string };
  readonly unsent?: {
    readonly text: string;
    readonly reason: "question_changed" | "nobody_left" | "send_failed";
    readonly acceptedAt?: string;
  };
  readonly check?: {
    readonly askedAt: string;
    readonly notFoundAt: string | null;
    readonly notFoundText?: string | null;
  };
}

const SERVER_NOW = "2026-12-25T10:00:00.000Z";
const SAFE: OptionEffect = { costsMoney: false, sendsOut: false, irreversible: false };
const COST: OptionEffect = { costsMoney: true, sendsOut: false, irreversible: false };

function makeView(overrides: Partial<AskItemView> = {}): AskItemView {
  return {
    groupId: "wg-1844-aaaaaa",
    entryId: "t1#1",
    version: 1,
    from: "t1",
    question: "默认问题",
    options: ["方案 A", "方案 B"],
    recommendation: "方案 B",
    ifUndecided: "等待确认",
    needs: "decide",
    optionEffects: [SAFE, SAFE],
    since: "2026-12-25T09:50:00.000Z",
    ...overrides,
  };
}

function StatefulAskPage(props: {
  readonly initialItems: readonly AskItemView[];
  readonly onAnswerSpy: (input: Parameters<AskPageProps["onAnswer"]>[0]) => Promise<void>;
  readonly onUndoSpy?: (input: Parameters<AskPageProps["onUndo"]>[0]) => Promise<void>;
}): ReactElement {
  const [items, setItems] = useState<readonly AskItemView[]>(props.initialItems);
  return (
    <AskPage
      locale="zh-CN"
      serverNow={SERVER_NOW}
      unreadable={[]}
      approvalsCount={0}
      items={items}
      onAnswer={async (input) => {
        await props.onAnswerSpy(input);
        setItems((prev) => prev.map((item) => (
          item.groupId === input.groupId && item.entryId === input.entryId
            ? {
                ...item,
                pending: {
                  text: input.text,
                  version: input.version,
                  sendAt: new Date(Date.now() + 10_000).toISOString(),
                },
              }
            : item
        )));
      }}
      onUndo={async (input) => {
        await props.onUndoSpy?.(input);
        setItems((prev) => prev.map((item) => {
          if (item.groupId !== input.groupId || item.entryId !== input.entryId) return item;
          const rest = { ...item };
          Reflect.deleteProperty(rest, "pending");
          return rest;
        }));
      }}
      onCheck={vi.fn(() => Promise.resolve())}
      onOpenApprovals={vi.fn()}
    />
  );
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("#1844 AskPage 单元测试", () => {
  it("推荐项排在最前，安全选项点一次直接触发 onAnswer", async () => {
    const onAnswer = vi.fn<AskPageProps["onAnswer"]>(() => Promise.resolve());
    render(
      <StrictMode>
        <AskPage
          locale="zh-CN" serverNow={SERVER_NOW} unreadable={[]} approvalsCount={0}
          items={[makeView()]} onAnswer={onAnswer} onUndo={vi.fn(() => Promise.resolve())}
          onCheck={vi.fn(() => Promise.resolve())} onOpenApprovals={vi.fn()}
        />
      </StrictMode>,
    );
    const buttons = screen.getAllByRole("button").filter((el) => /方案 [AB]/u.test(el.textContent));
    const firstButton = buttons[0];
    expect(firstButton?.textContent).toContain("方案 B");
    if (firstButton === undefined) throw new Error("Expected recommended option button");
    fireEvent.click(firstButton);
    await act(async () => { await Promise.resolve(); });
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer).toHaveBeenCalledWith({ groupId: "wg-1844-aaaaaa", entryId: "t1#1", version: 1, text: "方案 B" });
  });

  it("产生费用或影响未写清（null）的选项需要二次确认", () => {
    const onAnswer = vi.fn<AskPageProps["onAnswer"]>(() => Promise.resolve());
    render(
      <AskPage
        locale="zh-CN" serverNow={SERVER_NOW} unreadable={[]} approvalsCount={0}
        items={[makeView({ options: ["升级", "未知"], recommendation: "升级", optionEffects: [COST, null] })]}
        onAnswer={onAnswer} onUndo={vi.fn(() => Promise.resolve())}
        onCheck={vi.fn(() => Promise.resolve())} onOpenApprovals={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /升级/u }));
    expect(screen.getByRole("button", { name: /确认：.*升级/u })).toBeTruthy();
    expect(onAnswer).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /未知/u }));
    expect(screen.getByRole("button", { name: /确认：.*未知/u })).toBeTruthy();
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it("倒计时使用后台 serverNow（sendAt - serverNow），不受本地时钟偏移影响", () => {
    vi.useFakeTimers({ now: Date.parse(SERVER_NOW) + 60_000 });
    render(
      <AskPage
        locale="zh-CN" serverNow={SERVER_NOW} unreadable={[]} approvalsCount={0}
        items={[makeView({ pending: { text: "方案 B", version: 1, sendAt: "2026-12-25T10:00:07.000Z" } })]}
        onAnswer={vi.fn(() => Promise.resolve())} onUndo={vi.fn(() => Promise.resolve())}
        onCheck={vi.fn(() => Promise.resolve())} onOpenApprovals={vi.fn()}
      />,
    );
    expect(screen.getByText(/7\s*秒后发送/u)).toBeTruthy();
  });

  it("刚收起的 0.35 秒保护期内不响应下一次点选项，过期后恢复响应", async () => {
    vi.useFakeTimers({ now: Date.parse(SERVER_NOW) });
    const onAnswer = vi.fn<AskPageProps["onAnswer"]>(() => Promise.resolve());
    render(
      <StatefulAskPage
        initialItems={[
          makeView({ entryId: "t1#1", question: "第一题", options: ["选一", "选二"], recommendation: "选一" }),
          makeView({ entryId: "t1#2", question: "第二题", options: ["选三", "选四"], recommendation: "选三" }),
        ]}
        onAnswerSpy={onAnswer}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /选一/u }));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId("ask-card-pending")).toBeTruthy();
    expect(onAnswer).toHaveBeenCalledTimes(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    fireEvent.click(screen.getByRole("button", { name: /选三/u }));
    expect(onAnswer).toHaveBeenCalledTimes(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    fireEvent.click(screen.getByRole("button", { name: /选三/u }));
    await act(async () => { await Promise.resolve(); });
    expect(onAnswer).toHaveBeenCalledTimes(2);
  });

  it("撤回卡片 A 不会清掉刚收起卡片 B 的 0.35 秒保护期", async () => {
    vi.useFakeTimers({ now: Date.parse(SERVER_NOW) });
    const onAnswer = vi.fn<AskPageProps["onAnswer"]>(() => Promise.resolve());
    const onUndo = vi.fn<AskPageProps["onUndo"]>(() => Promise.resolve());
    render(
      <StatefulAskPage
        initialItems={[
          makeView({
            entryId: "t1#1",
            question: "卡片甲",
            options: ["甲一"],
            recommendation: "甲一",
            pending: { text: "甲一", version: 1, sendAt: "2026-12-25T10:00:10.000Z" },
          }),
          makeView({ entryId: "t1#2", question: "卡片乙", options: ["乙一"], recommendation: "乙一" }),
          makeView({ entryId: "t1#3", question: "卡片丙", options: ["丙一"], recommendation: "丙一" }),
        ]}
        onAnswerSpy={onAnswer}
        onUndoSpy={onUndo}
      />,
    );

    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    fireEvent.click(screen.getByRole("button", { name: /乙一/u }));
    await act(async () => { await Promise.resolve(); });
    expect(onAnswer).toHaveBeenCalledTimes(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    const undoFirst = screen.getAllByRole("button", { name: "撤回" })[0];
    if (undoFirst === undefined) throw new Error("Expected undo button");
    fireEvent.click(undoFirst);
    await act(async () => { await Promise.resolve(); });
    expect(onUndo).toHaveBeenCalledTimes(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    fireEvent.click(screen.getByRole("button", { name: /丙一/u }));
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });

  it("question_changed 不显示重试和转交，nobody_left 显示重试和转交", () => {
    const onAnswer = vi.fn<AskPageProps["onAnswer"]>(() => Promise.resolve());
    render(
      <AskPage
        locale="zh-CN" serverNow={SERVER_NOW} unreadable={[]} approvalsCount={0}
        items={[
          makeView({
            entryId: "t1#1",
            question: "新版问题",
            unsent: { text: "旧回答", reason: "question_changed", acceptedAt: SERVER_NOW },
          }),
          makeView({
            entryId: "t2#1",
            from: "t2",
            question: "AI 已关闭",
            unsent: { text: "我的答复", reason: "nobody_left", acceptedAt: SERVER_NOW },
          }),
        ]}
        onAnswer={onAnswer} onUndo={vi.fn(() => Promise.resolve())}
        onCheck={vi.fn(() => Promise.resolve())} onOpenApprovals={vi.fn()}
      />,
    );
    const cards = screen.getAllByTestId("ask-card");
    expect(cards).toHaveLength(2);
    expect(cards[0]?.textContent).toContain("问题已更新");
    expect(cards[0]?.textContent).toContain("的回答「旧回答」未送出");
    expect(cards[0]?.textContent).not.toContain("重试发送");
    expect(cards[0]?.textContent).not.toContain("转交对接");

    expect(cards[1]?.textContent).toContain("重试发送");
    expect(cards[1]?.textContent).toContain("转交对接");
  });

  it("要操作卡片点「标为已完成」和「反馈异常」提交对应内容", async () => {
    const onAnswer = vi.fn<AskPageProps["onAnswer"]>(() => Promise.resolve());
    render(
      <AskPage
        locale="zh-CN" serverNow={SERVER_NOW} unreadable={[]} approvalsCount={0}
        items={[
          makeView({ entryId: "t1#1", needs: "act", question: "操作一", steps: ["第一步"], device: "phone" }),
          makeView({ entryId: "t1#2", needs: "act", question: "操作二", steps: ["第二步"], device: "computer" }),
        ]}
        onAnswer={onAnswer} onUndo={vi.fn(() => Promise.resolve())}
        onCheck={vi.fn(() => Promise.resolve())} onOpenApprovals={vi.fn()}
      />,
    );
    const markDoneBtn = screen.getAllByRole("button", { name: "标为已完成" })[0];
    if (markDoneBtn === undefined) throw new Error("Expected mark done button");
    fireEvent.click(markDoneBtn);
    await act(async () => { await Promise.resolve(); });
    expect(onAnswer).toHaveBeenLastCalledWith({
      groupId: "wg-1844-aaaaaa", entryId: "t1#1", version: 1, text: "标为已完成",
    });

    const reportBtn = screen.getAllByRole("button", { name: "反馈异常" })[1];
    if (reportBtn === undefined) throw new Error("Expected report button");
    fireEvent.click(reportBtn);
    const input = screen.getByPlaceholderText("输入异常情况…");
    fireEvent.change(input, { target: { value: "按钮点不开" } });
    fireEvent.click(screen.getByRole("button", { name: "提交" }));
    await act(async () => { await Promise.resolve(); });
    expect(onAnswer).toHaveBeenLastCalledWith({
      groupId: "wg-1844-aaaaaa", entryId: "t1#2", version: 1, text: "异常：按钮点不开",
    });
  });

  it("已送达卡片渲染成一行留在原处", () => {
    render(
      <AskPage
        locale="zh-CN" serverNow={SERVER_NOW} unreadable={[]} approvalsCount={0}
        items={[makeView({ delivered: { text: "方案 B" } })]}
        onAnswer={vi.fn(() => Promise.resolve())} onUndo={vi.fn(() => Promise.resolve())}
        onCheck={vi.fn(() => Promise.resolve())} onOpenApprovals={vi.fn()}
      />,
    );
    const row = screen.getByTestId("ask-card-delivered");
    expect(row.textContent).toContain("默认问题");
    expect(row.textContent).toContain("方案 B");
    expect(row.textContent).toContain("已送达");
  });

  it("英文 unreadable 提示区分单复数且不写死工作组", () => {
    const { rerender } = render(
      <AskPage
        locale="en" serverNow={SERVER_NOW} unreadable={["index"]} approvalsCount={0}
        items={[]} onAnswer={vi.fn(() => Promise.resolve())} onUndo={vi.fn(() => Promise.resolve())}
        onCheck={vi.fn(() => Promise.resolve())} onOpenApprovals={vi.fn()}
      />,
    );
    expect(screen.getByRole("alert").textContent).toBe("1 source could not be read; this list may be incomplete");

    rerender(
      <AskPage
        locale="en" serverNow={SERVER_NOW} unreadable={["wg-1", "wg-2"]} approvalsCount={0}
        items={[]} onAnswer={vi.fn(() => Promise.resolve())} onUndo={vi.fn(() => Promise.resolve())}
        onCheck={vi.fn(() => Promise.resolve())} onOpenApprovals={vi.fn()}
      />,
    );
    expect(screen.getByRole("alert").textContent).toBe("2 sources could not be read; this list may be incomplete");
  });

  it("unreadable 非空时不显示「暂无等你定的事」，且不渲染延后/已处理/更改/一键全答", () => {
    render(
      <AskPage
        locale="zh-CN" serverNow={SERVER_NOW} unreadable={["wg-1844-aaaaaa"]} approvalsCount={1}
        items={[]} onAnswer={vi.fn(() => Promise.resolve())} onUndo={vi.fn(() => Promise.resolve())}
        onCheck={vi.fn(() => Promise.resolve())} onOpenApprovals={vi.fn()}
      />,
    );
    expect(screen.queryByText("暂无等你定的事")).toBeNull();
    expect(screen.getByText("1 个 AI 等你批准")).toBeTruthy();
    for (const forbidden of [/延后|Snooze/u, /已处理|Handled/u, /更改|Change/u, /一键全答|Answer all/u]) {
      expect(screen.queryByRole("button", { name: forbidden })).toBeNull();
    }
  });
});

describe("#1844 永远成立：连点最多送出一句", () => {
  it("同步连点同一选项两次只触发一次 onAnswer", () => {
    const onAnswer = vi.fn<AskPageProps["onAnswer"]>(() => Promise.resolve());
    render(
      <AskPage
        locale="zh-CN" serverNow={SERVER_NOW} unreadable={[]} approvalsCount={0}
        items={[makeView()]} onAnswer={onAnswer} onUndo={vi.fn(() => Promise.resolve())}
        onCheck={vi.fn(() => Promise.resolve())} onOpenApprovals={vi.fn()}
      />,
    );
    const btn = screen.getByRole("button", { name: /方案 B/u });
    fireEvent.click(btn);
    fireEvent.click(btn);
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });
});
