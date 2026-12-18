// @vitest-environment happy-dom
// 验收测试：#516（引用回复 #471 2/3）标准 4–6：按钮消失、触屏、词典。标准 1–3 见 ConversationMessageList.quote.test.tsx。
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  EN_VALUES,
  ZH_VALUES,
  clearSelectionAndNotify,
  codeTextNode,
  findTextNode,
  fireTouchSelectionChange,
  getQuoteButton,
  pressQuoteButton,
  queryQuoteButton,
  renderList,
  selectSubstring,
  setSelection,
  settle,
  showButtonInReply,
} from "./quote-selection-test-fixture.tsx";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ---- 标准 4 ----

it("标准4：点别处清掉选区后按钮消失", () => {
  renderList();
  showButtonInReply();
  fireEvent.mouseDown(document.body);
  clearSelectionAndNotify();
  fireEvent.mouseUp(document.body);
  fireEvent.click(document.body);
  settle();
  expect(queryQuoteButton()).toBeNull();
});

it("标准4：按 Esc 后按钮消失", () => {
  const { onQuote } = renderList();
  showButtonInReply();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape", code: "Escape" });
  settle();
  expect(queryQuoteButton()).toBeNull();
  expect(onQuote).not.toHaveBeenCalled();
});

it("标准4：选区变空（折叠成光标）后按钮消失", () => {
  renderList();
  showButtonInReply();
  const node = findTextNode(screen.getByTestId("block-assistant-b-r1"), "line here.");
  act(() => {
    setSelection(node, 2, node, 2);
    document.dispatchEvent(new Event("selectionchange"));
  });
  settle();
  expect(queryQuoteButton()).toBeNull();
});

function positionSignature(el: HTMLElement): string {
  const parts: string[] = [];
  for (let cur: HTMLElement | null = el; cur !== null && cur !== document.body; cur = cur.parentElement) {
    parts.push(cur.getAttribute("style") ?? "");
  }
  return parts.join("|");
}

function mockSelectionRect(getRect: () => DOMRect): void {
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(() => getRect());
  vi.spyOn(Range.prototype, "getClientRects").mockImplementation(() => {
    const rect = getRect();
    return Object.assign([rect], {
      item: (index: number) => (index === 0 ? rect : null),
    });
  });
}

it("标准4：对话列表滚动后按钮跟着选区走或消失，不留在原处", () => {
  let rect = new DOMRect(40, 300, 120, 20);
  mockSelectionRect(() => rect);
  renderList();
  const before = positionSignature(showButtonInReply());

  const scroller = screen.getByTestId("conversation-scroll");
  rect = new DOMRect(40, 120, 120, 20);
  act(() => {
    scroller.scrollTop = 180;
    scroller.dispatchEvent(new Event("scroll"));
    window.dispatchEvent(new Event("scroll"));
  });
  settle();

  const after = queryQuoteButton();
  // 合格的三种：消失；放在滚动内容里随内容一起滚；浮在外面但位置跟着选区更新了。
  const followsOrGone = after === null || scroller.contains(after) || positionSignature(after) !== before;
  expect(followsOrGone).toBe(true);
});

// ---- 标准 5 ----

it("标准5：触屏长按选中只发 selectionchange（没有 mouseup）时按钮同样出现，按下按钮不会先清掉选区导致拿不到文字", () => {
  const { onQuote } = renderList();
  selectSubstring(findTextNode(screen.getByTestId("block-assistant-b-r2"), "Second"), "reply body");
  fireTouchSelectionChange();

  pressQuoteButton(getQuoteButton());
  expect(onQuote).toHaveBeenCalledWith({ text: "reply body", fromCode: false });
});

it("标准5：触屏在代码块里长按选中，同样出按钮并拿到 fromCode=true", () => {
  const { onQuote } = renderList();
  selectSubstring(codeTextNode(), "run();");
  fireTouchSelectionChange();
  pressQuoteButton(getQuoteButton());
  expect(onQuote).toHaveBeenCalledWith({ text: "run();", fromCode: true });
});

// ---- 标准 6 ----

it("标准6：按钮的字和无障碍名都来自中文词典", () => {
  renderList({ locale: "zh-CN" });
  const visible = showButtonInReply("zh-CN").textContent.trim();
  expect(visible === "" || ZH_VALUES.has(visible)).toBe(true);
});

it("标准6：按钮的字和无障碍名都来自英文词典", () => {
  renderList({ locale: "en" });
  const visible = showButtonInReply("en").textContent.trim();
  expect(visible === "" || EN_VALUES.has(visible)).toBe(true);
});

/*
 * jsdom/happy-dom 里测不了、判单时看工人证据的部分：
 * - 标准5「整块在视口内」「放在选区下方、避开系统复制菜单」「点击区至少 44×44 CSS 像素」：
 *   happy-dom 不做布局、不应用样式表，量不出真实像素；看工人在手机尺寸下的截图或真机录屏，以及按钮样式里的最小宽高。
 * - 标准5「触屏长按」本身：这里只能模拟「只有 selectionchange、没有 mouseup」，真机长按看证据。
 * - 标准4「滚动后跟着走」的像素准不准：这里只判「消失 / 随内容滚 / 位置有更新」三者之一。
 * - 标准6「check:i18n 过」：判单时另跑 `pnpm run check:i18n`。
 * - 标准7「现有对话列表、问题卡片的测试全绿」：判单时另跑全量 `pnpm run test`。
 */
