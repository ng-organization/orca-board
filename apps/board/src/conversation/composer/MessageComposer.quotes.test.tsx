// @vitest-environment happy-dom
// #515 验收测试：发话框上方的引用预览和发送（验收标准第 2、3、4、5 条）。
// 第 4 条的像素布局（互不遮挡、390px 无横向滚动）和第 2 条的折叠行数、等宽字体在 happy-dom 里量不了，判单看工人截图证据。
import {
  AgentSummarySchema,
  parseJson,
  type AgentSummary,
  type SendAgentMessageOutput,
} from "@orca-board/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { MessageComposer } from "./MessageComposer.tsx";

afterEach(() => {
  cleanup();
});

interface Quote {
  readonly text: string;
  readonly fromCode: boolean;
}

const HAN = /\p{Script=Han}/u;

function makeAgent(status: "idle" | "waiting" = "idle"): AgentSummary {
  return AgentSummarySchema.parse({
    id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: null,
    projectId: "repo:1111111111111111", name: "claude-m1:t1",
    parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code", status,
    waitingKind: status === "waiting" ? "approval" : null,
    statusSince: "2026-12-10T09:00:00.000Z", activity: null, turnSeq: 1,
  });
}

interface RenderOptions {
  readonly quotes: readonly Quote[];
  readonly agent?: AgentSummary;
  readonly viewingPreviousSession?: boolean;
  readonly isDisconnected?: boolean;
  readonly locale?: "zh-CN" | "en";
  readonly failSend?: boolean;
}

function createQuotesTestFetch(options: RenderOptions, sent: string[]): typeof globalThis.fetch {
  return async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const msgMatch = /^\/api\/agents\/([^/]+)\/messages$/u.exec(decodeURIComponent(new URL(req.url).pathname));
    if (req.method === "POST" && msgMatch !== null) {
      const body = parseJson(await req.text(), z.looseObject({ text: z.string() }));
      sent.push(body.text);
      if (options.failSend === true) throw new Error("network down");
      return new Response(
        JSON.stringify({
          messageId: "msg:001122334455",
          agentId: msgMatch[1] ?? "m1:t1",
          deliveryState: "delivered",
          sentAt: "2026-12-10T09:00:01.000Z",
          imageCount: 0,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    // 图片上传和技能列表都挂着不回，只为让图片条停在「上传中」。
    return new Promise<Response>(() => undefined);
  };
}

function renderComposer(options: RenderOptions) {
  const sent: string[] = [];
  const onRemoveQuote = vi.fn<(index: number) => void>();
  const onQuotesSent = vi.fn<() => void>();
  const onMessageSent = vi.fn<(output: SendAgentMessageOutput, sentText: string) => void>();
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-owner",
    fetch: createQuotesTestFetch(options, sent),
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const buildTree = (quotes: readonly Quote[]) => (
    <QueryClientProvider client={queryClient}>
      <MessageComposer
        locale={options.locale ?? "zh-CN"}
        apiBundle={apiBundle}
        agent={options.agent ?? makeAgent()}
        viewingPreviousSession={options.viewingPreviousSession ?? false}
        isDisconnected={options.isDisconnected === true}
        onBackToCurrentSession={() => undefined}
        onOpenTerminalFallback={() => undefined}
        onMessageSent={onMessageSent}
        onUnauthorized={() => undefined}
        onVersionMismatch={() => undefined}
        quotes={quotes}
        onRemoveQuote={onRemoveQuote}
        onQuotesSent={onQuotesSent}
      />
    </QueryClientProvider>
  );
  const rendered = render(buildTree(options.quotes));
  return {
    sent,
    onRemoveQuote,
    onQuotesSent,
    onMessageSent,
    rerenderQuotes: (quotes: readonly Quote[]) => {
      rendered.rerender(buildTree(quotes));
    },
  };
}

/** 从引用文字往外找，第一个带按钮的祖先就是这段的卡片，里面唯一的按钮就是删除。 */
function removeButtonOf(quoteText: string): HTMLElement {
  const matches = screen.getAllByText(quoteText);
  let node: HTMLElement | null = matches[matches.length - 1] ?? null;
  while (node !== null) {
    const buttons = within(node).queryAllByRole("button");
    if (buttons.length === 1 && buttons[0] !== undefined) return buttons[0];
    if (buttons.length > 1) throw new Error(`「${quoteText}」所在卡片里不止一个按钮`);
    node = node.parentElement;
  }
  throw new Error(`没找到「${quoteText}」的删除按钮`);
}

function accessibleName(el: HTMLElement): string {
  return el.getAttribute("aria-label") ?? el.textContent;
}

function sendButton(): HTMLElement {
  return screen.getByTestId("composer-send-button");
}

function composerForm(): HTMLElement {
  return screen.getByTestId("message-composer");
}

const QUOTES: readonly Quote[] = [
  { text: "第一段引用的话", fromCode: false },
  { text: "const answer = 42;", fromCode: true },
];

it("验收2-每段引用一张卡片，显示引用文字", () => {
  renderComposer({ quotes: QUOTES });
  expect(screen.getAllByText("第一段引用的话").length).toBeGreaterThan(0);
  expect(screen.getAllByText("const answer = 42;").length).toBeGreaterThan(0);
  expect(removeButtonOf("第一段引用的话")).not.toBe(removeButtonOf("const answer = 42;"));
});

it("验收2-每张卡片的删除按钮有无障碍名，点了调 onRemoveQuote(该段序号)", async () => {
  const user = userEvent.setup();
  const { onRemoveQuote } = renderComposer({ quotes: QUOTES });
  const second = removeButtonOf("const answer = 42;");
  expect(accessibleName(second)).not.toBe("");
  await user.click(second);
  expect(onRemoveQuote).toHaveBeenLastCalledWith(1);
  await user.click(removeButtonOf("第一段引用的话"));
  expect(onRemoveQuote).toHaveBeenLastCalledWith(0);
  expect(onRemoveQuote).toHaveBeenCalledTimes(2);
});

it("验收2-没引用时不渲染引用区域（加了再清空，跟从没加过一样）", () => {
  const { rerenderQuotes } = renderComposer({ quotes: [] });
  const emptyHtml = composerForm().innerHTML;
  const emptyButtonCount = within(composerForm()).queryAllByRole("button").length;

  rerenderQuotes([{ text: "第一段引用的话", fromCode: false }]);
  expect(within(composerForm()).queryAllByRole("button")).toHaveLength(emptyButtonCount + 1);

  rerenderQuotes([]);
  expect(screen.queryByText("第一段引用的话")).toBeNull();
  expect(within(composerForm()).queryAllByRole("button")).toHaveLength(emptyButtonCount);
  expect(composerForm().innerHTML).toBe(emptyHtml);
});

it("验收3-有引用、没补话也能发，发出的是只有引用块的文字，成功后调 onQuotesSent", async () => {
  const user = userEvent.setup();
  const { sent, onQuotesSent } = renderComposer({ quotes: QUOTES });
  expect(sendButton()).toHaveProperty("disabled", false);
  await user.click(sendButton());
  await waitFor(() => {
    expect(onQuotesSent).toHaveBeenCalledTimes(1);
  });
  expect(sent).toEqual(["> 第一段引用的话\n\n> ```\n> const answer = 42;\n> ```"]);
});

it("验收3-有补话时发出的是引用块+空行+补的话", async () => {
  const user = userEvent.setup();
  const { sent, onQuotesSent, onMessageSent } = renderComposer({ quotes: QUOTES });
  await user.type(screen.getByTestId("composer-textarea"), "请解释一下");
  await user.click(sendButton());
  await waitFor(() => {
    expect(onQuotesSent).toHaveBeenCalledTimes(1);
  });
  const expected = "> 第一段引用的话\n\n> ```\n> const answer = 42;\n> ```\n\n请解释一下";
  expect(sent).toEqual([expected]);
  expect(onMessageSent.mock.calls[0]?.[1]).toBe(expected);
});

it("验收3-没引用时发话跟原来一样（发原文）", async () => {
  const user = userEvent.setup();
  const { sent, onMessageSent } = renderComposer({ quotes: [] });
  expect(sendButton()).toHaveProperty("disabled", true);
  await user.type(screen.getByTestId("composer-textarea"), "hello");
  await user.click(sendButton());
  await waitFor(() => {
    expect(onMessageSent).toHaveBeenCalledTimes(1);
  });
  expect(sent).toEqual(["hello"]);
});

it("验收3-发送失败时不调 onQuotesSent，引用留着能重发", async () => {
  const user = userEvent.setup();
  const { sent, onQuotesSent } = renderComposer({ quotes: QUOTES, failSend: true });
  await user.click(sendButton());
  await screen.findByRole("alert");
  expect(sent).toHaveLength(1);
  expect(onQuotesSent).not.toHaveBeenCalled();
  expect(screen.getAllByText("第一段引用的话").length).toBeGreaterThan(0);
  await waitFor(() => {
    expect(sendButton()).toHaveProperty("disabled", false);
  });
});

it.each([
  ["看旧对话", { viewingPreviousSession: true }],
  ["AI 不可发（等批准）", { agent: makeAgent("waiting") }],
] as const)("验收3（按 #654 U18 同步）-发话框锁住时（%s）换成只读锁住说明不渲染输入栏，上方引用预览照样显示且删除不可用", async (label, lock) => {
  expect(label).not.toBe("");
  const user = userEvent.setup();
  const { onRemoveQuote, sent } = renderComposer({ quotes: QUOTES, ...lock });
  expect(screen.getAllByText("第一段引用的话").length).toBeGreaterThan(0);
  expect(screen.getAllByText("const answer = 42;").length).toBeGreaterThan(0);
  expect(screen.getByTestId("composer-lock-banner")).toBeTruthy();
  expect(screen.queryByTestId("composer-textarea")).toBeNull();
  expect(screen.queryByTestId("composer-send-button")).toBeNull();
  const remove = removeButtonOf("第一段引用的话");
  expect(remove).toHaveProperty("disabled", true);
  expect(removeButtonOf("const answer = 42;")).toHaveProperty("disabled", true);
  await user.click(remove);
  expect(onRemoveQuote).not.toHaveBeenCalled();
  expect(sent).toEqual([]);
});

it("验收3（#653 U16 + #654 U18）-整站断网时保持置灰输入栏不出锁住说明，引用预览删除和发送均禁用", async () => {
  const user = userEvent.setup();
  const { onRemoveQuote, sent } = renderComposer({ quotes: QUOTES, isDisconnected: true });
  expect(screen.queryByTestId("composer-lock-banner")).toBeNull();
  expect(screen.getByTestId("composer-textarea")).toHaveProperty("disabled", true);
  expect(sendButton()).toHaveProperty("disabled", true);
  const remove = removeButtonOf("第一段引用的话");
  expect(remove).toHaveProperty("disabled", true);
  await user.click(remove);
  expect(onRemoveQuote).not.toHaveBeenCalled();
  expect(sent).toEqual([]);
});

it("验收4-引用预览跟图片条同时存在时都在页面上", async () => {
  renderComposer({ quotes: QUOTES });
  const file = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });
  fireEvent.drop(composerForm(), { dataTransfer: { items: [], files: [file], types: ["Files"] } });
  await screen.findByTestId("composer-image-strip");
  expect(screen.getByRole("button", { name: "移除图片 shot.png" })).toBeTruthy();
  expect(screen.getAllByText("第一段引用的话").length).toBeGreaterThan(0);
  expect(screen.getAllByText("const answer = 42;").length).toBeGreaterThan(0);
});

it("验收5-删除按钮的无障碍名随语言切换（中文词典有汉字，英文词典没有）", () => {
  renderComposer({ quotes: [{ text: "quoted words", fromCode: false }], locale: "en" });
  const enButton = removeButtonOf("quoted words");
  const enName = accessibleName(enButton);
  expect(enName.trim()).not.toBe("");
  expect(HAN.test(enName.replace("quoted words", ""))).toBe(false);
  cleanup();

  renderComposer({ quotes: [{ text: "quoted words", fromCode: false }], locale: "zh-CN" });
  const zhButton = removeButtonOf("quoted words");
  const zhName = accessibleName(zhButton);
  expect(HAN.test(zhName)).toBe(true);
  expect(zhName).not.toBe(enName);
});

it("#655 U19：单行引用小条显示「引用 · 」前缀与第一行非空原文，发送时仍发出完整多行引用块", async () => {
  const user = userEvent.setup();
  const multiLineQuote: Quote = {
    text: "\n  第一行关键结论\n第二行详细补充不应折成多行展示",
    fromCode: false,
  };
  const { sent } = renderComposer({ quotes: [multiLineQuote] });
  const item = screen.getByTestId("composer-quote-0");
  expect(item.textContent).toContain("引用 · ");
  expect(item.textContent).toContain("第一行关键结论");
  expect(item.textContent).not.toContain("第二行详细补充");

  await user.type(screen.getByTestId("composer-textarea"), "按这个来");
  await user.click(sendButton());
  await waitFor(() => {
    expect(sent).toEqual([">   第一行关键结论\n> 第二行详细补充不应折成多行展示\n\n按这个来"]);
  });
});
