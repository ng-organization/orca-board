/// <reference types="vite/client" />
// #1844（「等你定」页先做能答的）组件与纯判定单元测试。
// 按导出名在 work-groups/ 与 questions/ 里查找 AskPage（文件名由实现定）；
// 当前尚未实现时，测试红在「AskPage 尚未导出」的业务断言上，而非导入/类型错误。
import { act, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode, type ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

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
  readonly unsent?: { readonly text: string; readonly reason: "question_changed" | "nobody_left" | "send_failed" };
  readonly check?: { readonly askedAt: string; readonly notFoundAt: string | null };
}

interface AskPageProps {
  readonly locale: "zh-CN" | "en";
  readonly serverNow: string;
  readonly items: readonly AskItemView[];
  readonly unreadable: readonly string[];
  readonly approvalsCount: number;
  readonly onAnswer: (input: { readonly groupId: string; readonly entryId: string; readonly version: number; readonly text: string; readonly toLiaison?: boolean }) => Promise<void>;
  readonly onUndo: (input: { readonly groupId: string; readonly entryId: string }) => Promise<void>;
  readonly onCheck: (input: { readonly groupId: string; readonly entryId: string }) => Promise<void>;
  readonly onOpenApprovals: () => void;
}

const candidateModules = import.meta.glob<Record<string, unknown>>(
  [
    "../../work-groups/*.ts",
    "../../work-groups/*.tsx",
    "../../questions/*.ts",
    "../../questions/*.tsx",
    "!**/*.test.ts",
    "!**/*.test.tsx",
    "!**/*test-fixture*",
  ],
  { eager: true },
);

function findAskPage(): ComponentType<AskPageProps> | null {
  for (const mod of Object.values(candidateModules)) {
    const exported = mod["AskPage"];
    if (typeof exported === "function" || (typeof exported === "object" && exported !== null && "$$typeof" in exported)) {
      return exported as ComponentType<AskPageProps>;
    }
  }
  return null;
}

function requireAskPage(): ComponentType<AskPageProps> {
  const host = findAskPage();
  expect(host, "尚未实现并导出 AskPage 组件（#1844）").not.toBeNull();
  if (host === null) throw new Error("AskPage not exported yet");
  return host;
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

afterEach(() => {
  vi.useRealTimers();
});

describe("#1844 AskPage 单元测试", () => {
  it("推荐项排在最前，安全选项点一次直接触发 onAnswer", async () => {
    const AskPage = requireAskPage();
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
    expect(buttons[0]?.textContent).toContain("方案 B");
    fireEvent.click(buttons[0] as HTMLElement);
    await act(async () => { await Promise.resolve(); });
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer).toHaveBeenCalledWith({ groupId: "wg-1844-aaaaaa", entryId: "t1#1", version: 1, text: "方案 B" });
  });

  it("产生费用或影响未写清（null）的选项需要二次确认", () => {
    const AskPage = requireAskPage();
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
    const AskPage = requireAskPage();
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

  it("刚收起的 0.35 秒保护期内不响应下一次点选项", async () => {
    vi.useFakeTimers({ now: Date.parse(SERVER_NOW) });
    const AskPage = requireAskPage();
    const onAnswer = vi.fn<AskPageProps["onAnswer"]>(() => Promise.resolve());
    render(
      <AskPage
        locale="zh-CN" serverNow={SERVER_NOW} unreadable={[]} approvalsCount={0}
        items={[
          makeView({ entryId: "t1#1", question: "第一题", options: ["选一", "选二"], recommendation: "选一" }),
          makeView({ entryId: "t1#2", question: "第二题", options: ["选三", "选四"], recommendation: "选三" }),
        ]}
        onAnswer={onAnswer} onUndo={vi.fn(() => Promise.resolve())}
        onCheck={vi.fn(() => Promise.resolve())} onOpenApprovals={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /选一/u }));
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    fireEvent.click(screen.getByRole("button", { name: /选三/u }));
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });

  it("unreadable 非空时不显示「暂无等你定的事」，且不渲染延后/已处理/更改/一键全答", () => {
    const AskPage = requireAskPage();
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
    const AskPage = requireAskPage();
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
    expect(onAnswer.mock.calls.length).toBeLessThanOrEqual(1);
  });
});
