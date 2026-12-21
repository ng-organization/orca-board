// @vitest-environment happy-dom
// 判单打回测试：#871 标准4（iOS 27.3 Safari 模拟器 iPhone 18 Pro 实测）。
// 实测（判单记录在本组临时目录 verifier-871-judge/verdict-871.md）：
// 手指按在滚动区最底 57px 内长按选字，按住 2s 期间引用条确实没挂出；但手指一抬起（touchend），引用条在 1–3ms 内同步挂出、
// 把滚动区顶矮 57px，手指所在的点此刻落在引用条上。iOS 紧接着（touchend 后 2–10ms）按手指最后的位置收尾长按选区，
// 把选区终点挪到引用条后面的输入框（message-composer，偏移 0），选区从选中的词一路跨 15–17 段延伸到回复末尾；
// 约 150ms 后引用条因选区终点出了 AI 回复而收起，系统编辑菜单 XCUIElementTypeMenuItem 为 0（15/15 次）。
// 修复前基线（引用条在按住期间挂出）最终结果完全一样；手指离底 120px（引用条盖不到手指）时一切正常（引用条留着、菜单 4 项）。
// 这里把 iOS 的收尾行为建模成：touchend 后 2ms，若引用条已挂出且盖住手指落点，就把选区终点挪到输入框开头。
// 标准4 要求：松手后底部引用条正常挂出、选区不跨段延伸。
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { findTextNode, selectSubstring } from "../../conversation/messages/quote-selection-test-fixture.tsx";
import { ownerBlock, renderConversation, replyBlock, replyElement } from "../../conversation/messages/reply-markdown-test-fixture.tsx";

const BAR = "reply-quote-bar", REPLY_ID = "r-871-ios", OWNER_ID = "o-871-ios";
/** 滚动区可视区上沿、高度，以及引用条挂出来把它顶矮的高度（模拟器实测引用条高 57px）。 */
const SCROLLER_TOP = 56, SCROLLER_HEIGHT = 580, BAR_HEIGHT = 57;
const FULL_BOTTOM = SCROLLER_TOP + SCROLLER_HEIGHT;
const DOCKED_BOTTOM = FULL_BOTTOM - BAR_HEIGHT;
const START_SCROLL_TOP = 120, LINE_HEIGHT = 22;
/** iOS 在 touchend 之后多久按手指最后的位置收尾长按选区（模拟器实测最早 2ms）。 */
const IOS_GESTURE_END_MS = 2;

const REPLY_TEXT = [
  "相邻段落甲：这是紧挨着目标段落上方的一小段。",
  "**结论。**后文紧跟着写，中间不加空格。",
  "全角标点：「按住」、（别挡）；行吗？可以！……",
  "目标段落：iOS 27.3 Safari 上 touchend 之后才挂 shrink-0 引用条。",
  "相邻段落乙：这是紧挨着目标段落下方的一小段。",
  "后续段落：填充内容，保证目标段落下面还有内容。",
].join("\n\n");

const SAMPLES = [
  { name: "中英混排 Safari", anchor: "Safari" },
  { name: "中文不加空格的加粗 结论", anchor: "结论" },
  { name: "全角标点 按住", anchor: "按住" },
] as const;

const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");

beforeEach(() => { vi.useFakeTimers(); });

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  document.querySelector('[data-testid="message-composer"]')?.remove();
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (originalMatchMedia !== undefined) Object.defineProperty(window, "matchMedia", originalMatchMedia);
});

function mountReply() {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (media: string) => ({ media, matches: media === "(pointer: coarse)", addEventListener: () => undefined, removeEventListener: () => undefined }),
  });
  renderConversation([ownerBlock(OWNER_ID, "Owner 的提问。"), replyBlock(REPLY_ID, REPLY_TEXT)]);
  // 真页面里引用条后面紧跟输入框（滚动区 → 引用条 → 输入框）。
  const composer = document.createElement("div");
  composer.setAttribute("data-testid", "message-composer");
  composer.appendChild(document.createElement("textarea"));
  document.body.appendChild(composer);
  const scroller = screen.getByTestId("conversation-scroll");
  const barMounted = (): boolean => document.querySelector(`[data-testid="${BAR}"]`) !== null;
  Object.defineProperty(scroller, "getBoundingClientRect", {
    configurable: true,
    value: () => new DOMRect(0, SCROLLER_TOP, 390, barMounted() ? SCROLLER_HEIGHT - BAR_HEIGHT : SCROLLER_HEIGHT),
  });
  scroller.scrollTop = START_SCROLL_TOP;
  return { reply: replyElement(REPLY_ID), scroller, composer, barMounted };
}

/** 选区一行，底边在 bottom（scrollTop=120 时）；scrollTop 每多 1px 选区往上移 1px。 */
function placeSelection(scroller: HTMLElement, bottom: number): void {
  const shift = (): number => scroller.scrollTop - START_SCROLL_TOP;
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(16, bottom - LINE_HEIGHT - shift(), 150, LINE_HEIGHT));
  vi.spyOn(Range.prototype, "getClientRects").mockImplementation(() => {
    const rects = [new DOMRect(16, bottom - LINE_HEIGHT - shift(), 150, LINE_HEIGHT)];
    return Object.assign(rects, { item: (i: number) => rects[i] ?? null });
  });
}

const touchAt = (y: number) => ({ identifier: 1, clientX: 80, clientY: y });

/** 长按 anchor：按下、系统选中这个词、按住过了防抖；再按 iOS 次序抬起，并在 touchend 后 2ms 模拟 iOS 收尾长按选区。 */
function longPressAndRelease(env: ReturnType<typeof mountReply>, anchor: string, fingerY: number): void {
  const target = findTextNode(env.reply, anchor).parentElement ?? env.reply;
  act(() => {
    fireEvent.pointerDown(target, { pointerType: "touch", pointerId: 1, isPrimary: true, clientX: 80, clientY: fingerY });
    fireEvent.touchStart(target, { touches: [touchAt(fingerY)], changedTouches: [touchAt(fingerY)] });
  });
  selectSubstring(findTextNode(env.reply, anchor), anchor);
  act(() => { document.dispatchEvent(new Event("selectionchange")); vi.advanceTimersByTime(1500); });
  expect(env.barMounted()).toBe(false);

  act(() => {
    fireEvent.pointerUp(target, { pointerType: "touch", pointerId: 1, clientX: 80, clientY: fingerY });
    fireEvent.touchEnd(target, { touches: [], changedTouches: [touchAt(fingerY)] });
  });
  act(() => { vi.advanceTimersByTime(IOS_GESTURE_END_MS); });
  // iOS 收尾：手指落点此刻若被引用条盖住（落在缩高后的滚动区底边以下），选区终点被挪到引用条后面的输入框开头。
  if (env.barMounted() && fingerY >= DOCKED_BOTTOM) {
    const sel = document.getSelection();
    act(() => {
      sel?.extend(env.composer, 0);
      document.dispatchEvent(new Event("selectionchange"));
    });
  }
  act(() => { vi.advanceTimersByTime(1500); });
}

function expectBarStillShowsWord(anchor: string): void {
  expect(document.getSelection()?.toString()).toBe(anchor);
  const bar = screen.queryByTestId(BAR);
  expect(bar).not.toBeNull();
  if (bar !== null) expect(within(bar).getByRole("button").textContent).toContain(anchor);
}

it.each(SAMPLES.flatMap((s) => [15, 50].map((d) => ({ ...s, d }))))(
  "#871 标准4 iOS 实测：手指在最底 57px 内（离底 $d px）长按选中$name，松手后 iOS 收尾长按选区时手指不该被刚挂出的引用条盖住——引用条留着、选区不跨段延伸",
  ({ anchor, d }) => {
    const env = mountReply();
    const fingerY = FULL_BOTTOM - d;
    placeSelection(env.scroller, fingerY + 10);
    longPressAndRelease(env, anchor, fingerY);
    expect(screen.queryByTestId(BAR)).not.toBeNull();
    expectBarStillShowsWord(anchor);
  },
);

it("#871 标准4 对照：手指离底 120px（引用条盖不到手指）长按选中 Safari，松手后引用条留着、选区就是这个词", () => {
  const env = mountReply();
  const fingerY = FULL_BOTTOM - 120;
  placeSelection(env.scroller, fingerY + 10);
  longPressAndRelease(env, "Safari", fingerY);
  expectBarStillShowsWord("Safari");
  expect(env.scroller.scrollTop).toBe(START_SCROLL_TOP);
});
