// @vitest-environment happy-dom
// 验收测试：#886。iPhone 上选区已经完整露在滚动区里、离底部引用条不到 8px 时，不再为凑 8px 留白去补滚
// （补滚 3–6px 会把刚弹出的 iOS 系统编辑菜单收起）；选区真被引用条盖住时照旧补滚让位、留 8px（#736）；
// 电脑鼠标模式不受影响。
// 标准1：触屏下选区完整可见、距引用条 0 / 3 / 6 / 7px，以及 9px，挂出引用条或手指松手后都不改 scrollTop。
// 标准2：触屏下选区底部超出可视底边（被引用条盖住）1px / 6px，照旧补滚到留出 8px，且不切掉选区顶部。
// 标准3：pointer: fine 下浮层照旧贴在选区右下、不改 scrollTop、点了照常引用。
// 标准4（iOS 系统编辑菜单是否保留）happy-dom 测不了，留给判单时在 iOS 27.3 Safari 模拟器实测，这里不起模拟器。
// 回复走真实的对话列表和 Markdown 排版；版面 happy-dom 量不出来，滚动区和选区的位置用桩：
// 滚动区可视底边 = 引用条上沿（引用条是滚动区外的 shrink-0 一行）。
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findTextNode, getQuoteButton, pressQuoteButton, selectSubstring, setSelection } from "./quote-selection-test-fixture.tsx";
import { renderConversation, replyBlock, replyElement } from "./reply-markdown-test-fixture.tsx";

const BAR = "reply-quote-bar";
const BUTTON = "reply-quote-button";
const SCROLLER_RECT = new DOMRect(0, 56, 390, 580);
const SCROLLER_BOTTOM = SCROLLER_RECT.bottom;
const START_SCROLL_TOP = 100;
const LINE_HEIGHT_PX = 22;
const LINE_LEFT_PX = 16;
const LAST_LINE_WIDTH_PX = 180;
const MARGIN_PX = 8;
const REPLY_ID = "r-886";

const LONG_PARAGRAPH =
  "长段落样例：这一段故意写得很长，用来模拟 AI 回复里常见的大段说明文字。手指长按选中整段以后，选区会跨好几行，" +
  "最后一行刚好停在底部引用条上方不远的地方；这时候选区其实已经完整露在滚动区里了，系统编辑菜单也已经弹出来，" +
  "页面不应该再为了凑出八个像素的留白去推动滚动位置，否则菜单会被收起，用户还得再点一次才能把它叫回来。";

const REPLY_TEXT = [
  "**结论。**后文先说明为什么：选区已经完整露出来时，不该再往上推。",
  "全角标点样例：「引用条」、（底部）；真的？不行！……",
  "中英混排样例：iOS 27.3 Safari 上 shrink-0 引用条挂出来时 scrollTop 不动。",
  LONG_PARAGRAPH,
].join("\n\n");

interface ContentSample {
  readonly name: string;
  /** 选区占几行（最后一行贴在给定的底边上）。 */
  readonly lines: number;
  /** 在回复里选中这段，返回看到的字。 */
  readonly select: (reply: HTMLElement) => string;
}

const SAMPLES: readonly ContentSample[] = [
  {
    name: "中文不加空格的加粗 **结论。**后文",
    lines: 1,
    select: (reply) => {
      expect(Array.from(reply.querySelectorAll("strong"), (el) => el.textContent)).toContain("结论。");
      const after = findTextNode(reply, "后文先说明");
      setSelection(findTextNode(reply, "结论。"), 0, after, after.data.indexOf("后文") + 2);
      return "结论。后文";
    },
  },
  {
    name: "全角标点",
    lines: 1,
    select: (reply) => {
      selectSubstring(findTextNode(reply, "「引用条」"), "「引用条」、（底部）；真的？不行！");
      return "「引用条」、（底部）；真的？不行！";
    },
  },
  {
    name: "中英混排",
    lines: 1,
    select: (reply) => {
      selectSubstring(findTextNode(reply, "iOS 27.3 Safari"), "iOS 27.3 Safari 上 shrink-0 引用条");
      return "iOS 27.3 Safari 上 shrink-0 引用条";
    },
  },
  {
    name: "长段落（整段跨 6 行）",
    lines: 6,
    select: (reply) => {
      const node = findTextNode(reply, "长段落样例");
      setSelection(node, 0, node, node.data.length);
      return node.data;
    },
  },
];

const BOLD_SAMPLE = SAMPLES[0];
const LONG_SAMPLE = SAMPLES[3];

const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (originalMatchMedia !== undefined) Object.defineProperty(window, "matchMedia", originalMatchMedia);
});

/** 手机（触屏 coarse）或电脑（鼠标 fine）。 */
function setPointer(kind: "coarse" | "fine"): void {
  const wanted = `(pointer: ${kind})`;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (media: string) => ({
      media, matches: media === wanted, addEventListener: () => undefined, removeEventListener: () => undefined,
    }),
  });
}

/**
 * 选区最后一行底边落在 bottom；整段选区从 top 起（默认按行数往上推）。
 * 每一行一个矩形，最后一行是引用浮层和补滚看的那一行。
 */
function placeSelection(bottom: number, lines: number, top: number = bottom - LINE_HEIGHT_PX * lines): void {
  const lineRects = [...Array(lines).keys()].map((i) => {
    const isLast = i === lines - 1;
    return new DOMRect(LINE_LEFT_PX, bottom - LINE_HEIGHT_PX * (lines - i), isLast ? LAST_LINE_WIDTH_PX : 358, LINE_HEIGHT_PX);
  });
  const full = new DOMRect(LINE_LEFT_PX, top, 358, bottom - top);
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(() => full);
  vi.spyOn(Range.prototype, "getClientRects").mockImplementation(() =>
    Object.assign([...lineRects], { item: (i: number) => lineRects[i] ?? null }),
  );
}

/** 渲染一条真实排版的 AI 回复，滚动区可视区固定为 56–636（636 即引用条上沿），并停在 scrollTop=100。 */
function mountReply(pointer: "coarse" | "fine") {
  setPointer(pointer);
  const { onQuote } = renderConversation([replyBlock(REPLY_ID, REPLY_TEXT)]);
  const scroller = screen.getByTestId("conversation-scroll");
  Object.defineProperty(scroller, "getBoundingClientRect", { configurable: true, value: () => SCROLLER_RECT });
  scroller.scrollTop = START_SCROLL_TOP;
  return { reply: replyElement(REPLY_ID), scroller, onQuote };
}

function notifySelectionAndDebounce(): void {
  act(() => {
    document.dispatchEvent(new Event("selectionchange"));
    vi.advanceTimersByTime(200);
  });
}

function fingerDown(target: Element): void {
  fireEvent.touchStart(target, { touches: [{ clientX: 60, clientY: 600 }], changedTouches: [{ clientX: 60, clientY: 600 }] });
  fireEvent.pointerDown(target, { pointerType: "touch", clientX: 60, clientY: 600 });
}

function fingerUp(target: Element): void {
  fireEvent.touchEnd(target, { touches: [], changedTouches: [{ clientX: 60, clientY: 600 }] });
  fireEvent.pointerUp(target, { pointerType: "touch", clientX: 60, clientY: 600 });
}

type Flow = "直接挂出引用条" | "手指松手冲刷挂起的滚动检查";
const FLOWS: readonly Flow[] = ["直接挂出引用条", "手指松手冲刷挂起的滚动检查"];

/** 按给定流程在手机上选中一段，挂出引用条；返回看到的字。 */
function selectOnPhone(flow: Flow, reply: HTMLElement, sample: ContentSample): string {
  const paragraph = reply.querySelector("p") ?? reply;
  if (flow === "直接挂出引用条") {
    const text = sample.select(reply);
    notifySelectionAndDebounce();
    return text;
  }
  act(() => { fingerDown(paragraph); });
  const text = sample.select(reply);
  notifySelectionAndDebounce();
  expect(screen.queryByTestId(BAR)).toBeNull();
  act(() => { fingerUp(paragraph); vi.advanceTimersByTime(16); });
  expect(screen.queryByTestId(BAR)).not.toBeNull();
  return text;
}

/** 等所有计时跑完，确认没有迟到的补滚。 */
function settleAll(): void {
  act(() => { vi.advanceTimersByTime(1500); });
}

function expectDockedBarShowing(text: string): void {
  expect(screen.queryByTestId(BAR)).not.toBeNull();
  expect(screen.getByTestId(BUTTON).textContent).toContain(text.slice(0, 4));
}

// ---- 标准1：选区完整可见时不补滚 ----

const VISIBLE_GAPS_PX = [0, 3, 6, 7, 9] as const;

describe.each(SAMPLES)("$name", (sample) => {
  const cases = VISIBLE_GAPS_PX.flatMap((gap) => FLOWS.map((flow) => ({ gap, flow })));
  it.each(cases)("#886 标准1 触屏选区完整可见、距底部引用条 $gap px，$flow 不改 scrollTop", ({ gap, flow }) => {
    const { reply, scroller } = mountReply("coarse");
    placeSelection(SCROLLER_BOTTOM - gap, sample.lines);
    const text = selectOnPhone(flow, reply, sample);
    settleAll();
    expectDockedBarShowing(text);
    expect(scroller.scrollTop).toBe(START_SCROLL_TOP);
  });
});

// ---- 标准2：选区真被引用条盖住时照旧补滚（#736） ----

const COVERED_OVERFLOWS_PX = [1, 6] as const;

describe.each(SAMPLES)("$name", (sample) => {
  const cases = COVERED_OVERFLOWS_PX.flatMap((overflow) => FLOWS.map((flow) => ({ overflow, flow })));
  it.each(cases)(
    "#886 标准2 触屏选区底部被引用条盖住 $overflow px，$flow 后补滚到完整可见并留 8px",
    ({ overflow, flow }) => {
      const { reply, scroller } = mountReply("coarse");
      placeSelection(SCROLLER_BOTTOM + overflow, sample.lines);
      const text = selectOnPhone(flow, reply, sample);
      settleAll();
      expectDockedBarShowing(text);
      // 推完以后选区最后一行底边 = 引用条上沿往上 8px。
      expect(scroller.scrollTop).toBe(START_SCROLL_TOP + overflow + MARGIN_PX);
    },
  );
});

it.each(FLOWS)("#886 标准2 触屏选区被盖住 6px 但整段顶部只离滚动区上沿 10px，%s 后补滚受顶部保护、不切掉选区顶部", (flow) => {
  if (LONG_SAMPLE === undefined) throw new Error("missing long sample");
  const { reply, scroller } = mountReply("coarse");
  const selectionTop = SCROLLER_RECT.top + 10;
  placeSelection(SCROLLER_BOTTOM + 6, LONG_SAMPLE.lines, selectionTop);
  const text = selectOnPhone(flow, reply, LONG_SAMPLE);
  settleAll();
  expectDockedBarShowing(text);
  const pushed = scroller.scrollTop - START_SCROLL_TOP;
  // 顶部留 8px 后最多只能推 2px（#736 原规矩），仍要推，但不能把选区顶部推出滚动区。
  expect(pushed).toBe(2);
  expect(selectionTop - pushed).toBeGreaterThanOrEqual(SCROLLER_RECT.top + MARGIN_PX);
});

// ---- 标准3：电脑鼠标模式不受影响 ----

const DESKTOP_CASES = [
  { label: "完整可见、离滚动区底边 3px", bottom: SCROLLER_BOTTOM - 3 },
  { label: "超出滚动区底边 6px", bottom: SCROLLER_BOTTOM + 6 },
] as const;

it.each(DESKTOP_CASES)(
  "#886 标准3 电脑鼠标模式（pointer: fine）选区$label时浮层照旧贴在选区右下、不改 scrollTop、点了照常引用",
  ({ bottom }) => {
    if (BOLD_SAMPLE === undefined) throw new Error("missing bold sample");
    const { reply, scroller, onQuote } = mountReply("fine");
    placeSelection(bottom, BOLD_SAMPLE.lines);
    const text = BOLD_SAMPLE.select(reply);
    act(() => { document.dispatchEvent(new Event("selectionchange")); });
    fireEvent.mouseUp(reply);
    settleAll();

    expect(screen.queryByTestId(BAR)).toBeNull();
    const pill = screen.getByTestId(BUTTON);
    expect(pill.className).toContain("fixed");
    expect(pill.style.top).toBe(`${String(bottom + MARGIN_PX)}px`);
    expect(pill.style.left).toBe(`${String(LINE_LEFT_PX + LAST_LINE_WIDTH_PX + MARGIN_PX)}px`);
    expect(scroller.scrollTop).toBe(START_SCROLL_TOP);

    pressQuoteButton(getQuoteButton());
    expect(onQuote).toHaveBeenCalledTimes(1);
    expect(onQuote).toHaveBeenCalledWith({ text, fromCode: false });
  },
);
