// @vitest-environment happy-dom
import type { ContractOutputs, WorkGroupInboxEntry } from "@orca-board/contract";
import { ORPCError } from "@orpc/client";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AskPageConnected } from "../../work-groups/AskPageConnected.tsx";
import type { AskPageApi } from "../../work-groups/use-ask-page.ts";

type ListAsksOutput = ContractOutputs["workGroups"]["listAsks"];
type InboxPending = NonNullable<WorkGroupInboxEntry["pending"]>;

const SERVER_NOW = "2026-12-25T10:00:00.000Z";
const NOW_MS = Date.parse(SERVER_NOW);
const GROUP_ID = "wg-1844-aaaaaa";
const PROJECT_ID = "repo:2222222222222222";
const SAFE = { costsMoney: false, sendsOut: false, irreversible: false };
const COST = { costsMoney: true, sendsOut: false, irreversible: false };

function isoAt(offsetMs: number): string {
  return new Date(NOW_MS + offsetMs).toISOString();
}

function makeEntry(overrides: Partial<WorkGroupInboxEntry> = {}, optionEffects = [SAFE, SAFE]): WorkGroupInboxEntry {
  return {
    id: "t1#1", seq: 1, time: isoAt(-600_000), from: "m1:t1", role: "lead", kind: "decide",
    summary: "默认问题 -> 方案 B", links: [], read: false,
    ask: {
      question: "默认问题", options: ["方案 A", "方案 B"], recommendation: "方案 B", reason: "默认原因",
      needs: "decide", optionEffects, version: 1, since: isoAt(-600_000), fromLead: true, issueNumber: 1844, projectId: PROJECT_ID,
    },
    ...overrides,
  };
}

function makePending(text: string, acceptedOffsetMs = 0): InboxPending {
  return {
    text, by: { kind: "owner", terminalId: null }, version: 1,
    acceptedAt: isoAt(acceptedOffsetMs), sendAt: isoAt(acceptedOffsetMs + 10_000), toLiaison: false,
  };
}

function listOf(entries: readonly WorkGroupInboxEntry[], now = SERVER_NOW): ListAsksOutput {
  return { now, items: entries.map((entry) => ({ groupId: GROUP_ID, projectId: PROJECT_ID, entry })), unreadable: [] };
}

function renderPage(overrides: Partial<AskPageApi>) {
  const listeners = new Set<() => void>();
  const api = {
    listAsks: vi.fn<AskPageApi["listAsks"]>(overrides.listAsks ?? (() => Promise.resolve(listOf([makeEntry()])))),
    answer: vi.fn<AskPageApi["answer"]>(
      overrides.answer ?? ((input) => Promise.resolve({ status: "pending", entry: makeEntry({ pending: makePending(input.text) }) })),
    ),
    undoAnswer: vi.fn<AskPageApi["undoAnswer"]>(overrides.undoAnswer ?? (() => Promise.resolve({ status: "undone", entry: makeEntry() }))),
    checkAnswer: vi.fn<AskPageApi["checkAnswer"]>(overrides.checkAnswer ?? (() => Promise.resolve({ entry: makeEntry() }))),
  };
  render(
    <AskPageConnected
      locale="zh-CN" api={api} approvalsCount={0} onOpenApprovals={vi.fn()}
      subscribeInboxChanged={(listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; }}
    />,
  );
  const pushInboxChanged = async (): Promise<void> => {
    await act(async () => {
      for (const listener of listeners) listener();
      await vi.advanceTimersByTimeAsync(0);
    });
  };
  return { api, pushInboxChanged };
}

async function settle(ms = 0): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW_MS });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("「等你定」页写的跟实际一致", () => {
  it("撤回没成功时不说「未送出」：那句到点照样会送", async () => {
    renderPage({
      listAsks: () => Promise.resolve(listOf([makeEntry({ pending: makePending("方案 B") })])),
      undoAnswer: () => Promise.reject(new TypeError("Failed to fetch")),
    });
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "撤回" }));
    await settle();
    expect(screen.getByRole("alert").textContent).not.toContain("未送出");
  });

  it("「其他」里写的字没发出去时，还在页面上能重发", async () => {
    renderPage({ answer: () => Promise.reject(new TypeError("Failed to fetch")) });
    await settle();
    const text = "先停两天，等账单出来再说";
    fireEvent.change(screen.getByPlaceholderText("输入其他回答…"), { target: { value: text } });
    fireEvent.click(screen.getByRole("button", { name: "提交" }));
    await settle();
    const kept = [...document.querySelectorAll("input")].map((input) => input.value).join("");
    expect(`${document.body.textContent}${kept}`).toContain(text);
  });

  it("缺问题正文的待答条目不当成「暂无」", async () => {
    const recovered: WorkGroupInboxEntry = {
      id: "t1#2", seq: 2, time: SERVER_NOW, from: "m1:t1", role: "lead", kind: "decide",
      summary: "Recovered decide report #2 from m1:t1", links: [], read: false, recoveredFromLabel: true,
    };
    renderPage({ listAsks: () => Promise.resolve(listOf([recovered])) });
    await settle();
    expect(screen.queryByText("暂无等你定的事")).toBeNull();
  });

  it("另一台设备撤回后改答，这台写的已送达是真送出的那句", async () => {
    const lists = [
      listOf([makeEntry()]),
      listOf([makeEntry({ pending: makePending("方案 B", 3_000) })], isoAt(3_000)),
      listOf([], isoAt(14_000)),
    ];
    const { pushInboxChanged } = renderPage({ listAsks: () => Promise.resolve(lists.shift() ?? listOf([], isoAt(14_000))) });
    await settle();
    fireEvent.click(screen.getByRole("button", { name: /方案 A/u }));
    await settle();
    await pushInboxChanged();
    await pushInboxChanged();
    expect(screen.queryByTestId("ask-card-delivered")?.textContent ?? "").not.toContain("方案 A");
  });

  it("收下之前就在路上的旧列表不把收起的卡片重新摊开，送出后仍留一行", async () => {
    let resolveStale: (value: ListAsksOutput) => void = () => undefined;
    const responses: (() => Promise<ListAsksOutput>)[] = [
      () => Promise.resolve(listOf([makeEntry()])),
      () => new Promise((resolve) => { resolveStale = resolve; }),
      () => Promise.resolve(listOf([makeEntry({ pending: makePending("方案 B") })], isoAt(1_000))),
      () => Promise.resolve(listOf([], isoAt(11_000))),
    ];
    const { pushInboxChanged } = renderPage({ listAsks: () => (responses.shift() ?? (() => Promise.resolve(listOf([], isoAt(11_000)))))() });
    await settle();
    await pushInboxChanged();
    fireEvent.click(screen.getByRole("button", { name: /方案 B/u }));
    await settle();
    expect(screen.queryByTestId("ask-card-pending")).not.toBeNull();
    await act(async () => {
      resolveStale(listOf([makeEntry()]));
      await Promise.resolve();
    });
    expect(screen.queryByTestId("ask-card")).toBeNull();
    await pushInboxChanged();
    await pushInboxChanged();
    expect(screen.queryByTestId("ask-card-delivered")).not.toBeNull();
  });

  it("倒计时跟后台的钟对得上，不多出一秒", async () => {
    renderPage({ answer: (input) => Promise.resolve({ status: "pending", entry: makeEntry({ pending: makePending(input.text, 5_000) }) }) });
    await settle();
    await settle(5_000);
    fireEvent.click(screen.getByRole("button", { name: /方案 B/u }));
    await settle();
    for (let second = 0; second < 5; second += 1) await settle(1_000);
    expect(screen.getByText(/秒后发送/u).textContent).toBe("5 秒后发送");
  });

  it("要花钱的选项双击不算确认过", async () => {
    const { api } = renderPage({ listAsks: () => Promise.resolve(listOf([makeEntry({}, [COST, COST])])) });
    await settle();
    fireEvent.click(screen.getByRole("button", { name: /方案 B/u }));
    await settle(120);
    fireEvent.click(screen.getByRole("button", { name: /方案 B/u }));
    await settle();
    expect(api.answer).not.toHaveBeenCalled();
    await settle(1_000);
    fireEvent.click(screen.getByRole("button", { name: /确认：.*方案 B/u }));
    await settle();
    expect(api.answer).toHaveBeenCalledTimes(1);
  });

  it("段标题的件数不算已送达的", async () => {
    const lists = [listOf([makeEntry()]), listOf([], isoAt(11_000))];
    const { pushInboxChanged } = renderPage({ listAsks: () => Promise.resolve(lists.shift() ?? listOf([], isoAt(11_000))) });
    await settle();
    fireEvent.click(screen.getByRole("button", { name: /方案 B/u }));
    await settle();
    await pushInboxChanged();
    expect(screen.queryByTestId("ask-card-delivered")).not.toBeNull();
    expect(screen.getByRole("heading", { name: /要回答/u }).textContent).not.toContain("1");
  });

  it("核对过一次没找到，再点「标为已回答」没发出去时要说一声", async () => {
    const check = { askedAt: isoAt(-60_000), notFoundAt: isoAt(-30_000), notFoundText: null };
    renderPage({
      listAsks: () => Promise.resolve(listOf([makeEntry({ check })])),
      checkAnswer: () => Promise.reject(new TypeError("Failed to fetch")),
    });
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "标为已回答" }));
    await settle();
    expect(screen.queryByRole("alert")?.textContent ?? "").toContain("核对");
  });

  it("撤回失败的提示，刷新后对得上就收掉", async () => {
    const lists = [listOf([makeEntry({ pending: makePending("方案 B") })]), listOf([makeEntry()])];
    const { pushInboxChanged } = renderPage({
      listAsks: () => Promise.resolve(lists.shift() ?? listOf([makeEntry()])),
      undoAnswer: () => Promise.reject(new TypeError("Failed to fetch")),
    });
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "撤回" }));
    await settle();
    expect(screen.queryByRole("alert")).not.toBeNull();
    await pushInboxChanged();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("核对没发出去的提示，刷新后看到新的核对记录就收掉", async () => {
    const before = { askedAt: isoAt(-60_000), notFoundAt: isoAt(-30_000), notFoundText: null };
    const after = { askedAt: isoAt(0), notFoundAt: null, notFoundText: null };
    const lists = [listOf([makeEntry({ check: before })]), listOf([makeEntry({ check: before })])];
    const { pushInboxChanged } = renderPage({
      listAsks: () => Promise.resolve(lists.shift() ?? listOf([makeEntry({ check: after })])),
      checkAnswer: () => Promise.reject(new TypeError("Failed to fetch")),
    });
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "标为已回答" }));
    await settle();
    await pushInboxChanged();
    expect(screen.queryByRole("alert")).not.toBeNull();
    await pushInboxChanged();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("刚收起的 0.35 秒里提交「其他」被忽略时，写的字还在", async () => {
    const { api } = renderPage({ listAsks: () => Promise.resolve(listOf([makeEntry(), makeEntry({ id: "t1#2", seq: 2 })])) });
    await settle();
    const [firstOption] = screen.getAllByRole("button", { name: /方案 B/u });
    if (firstOption === undefined) throw new Error("expected an option");
    fireEvent.click(firstOption);
    await settle();
    const input = screen.getByPlaceholderText<HTMLInputElement>("输入其他回答…");
    fireEvent.change(input, { target: { value: "再等等" } });
    fireEvent.click(screen.getByRole("button", { name: "提交" }));
    await settle();
    expect(api.answer).toHaveBeenCalledTimes(1);
    expect(input.value).toBe("再等等");
  });

  it.each([
    ["machine_offline", "连不上"],
    ["no_liaison", "没有可用的对接"],
    ["read_failed", "读不到"],
    ["send_failed", "未送出"],
  ])("没送出的原因是 %s 时，卡片写「%s」，不写已关闭", async (reason, expected) => {
    renderPage({
      answer: () => Promise.reject(new ORPCError("BACKEND_UNAVAILABLE", {
        status: 503, data: { params: { reason }, retryable: true, aiHint: "retry_with_backoff" },
      })),
    });
    await settle();
    fireEvent.click(screen.getByRole("button", { name: /方案 B/u }));
    await settle();
    const card = screen.getByTestId("ask-card");
    expect(card.textContent).toContain(expected);
    expect(card.textContent).not.toContain("已关闭");
  });
});
