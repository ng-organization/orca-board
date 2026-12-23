// @vitest-environment happy-dom
// iPhone 上挂出底部引用条后的补滚：选区还完整露着就一动不动（补滚几像素会把 iOS 系统编辑菜单收起，#886）；
// 被引用条盖住才往上让，让到离引用条 8px（#736），而且不把整段选区的顶边推出滚动区。
// 像素只查边界两侧：正好贴着引用条上沿、超出 1px。电脑鼠标不补滚，见 ReplyQuoteButton.position.test.tsx。
import { expect, it } from "vitest";
import {
  changeSelection, DOCKED_BOTTOM, elementOf, expectDockedBar, lift, MARGIN, mountReplies, placeSelection, press, SCROLLER_TOP, selectSpan,
  setupQuoteTests, START_SCROLL_TOP, wait,
} from "../../testing/conversation/reply-quote-touch-test-fixture.tsx";
import { replyBlock, replyElement } from "./reply-markdown-test-fixture.tsx";

const REPLY_TEXT = "**结论。**后文先说明为什么：全角标点「引用条」、（底部）；真的？不行！中英混排 iOS 27.3 Safari 上选中好几行，最后一行停在引用条旁边。";
const TAIL = "最后一行停在引用条旁边。";
const WHOLE = "结论。后文先说明为什么：全角标点「引用条」、（底部）；真的？不行！中英混排 iOS 27.3 Safari 上选中好几行，最后一行停在引用条旁边。";
const LINES = 5;

setupQuoteTests();

function mountPhone() {
  const { scroller } = mountReplies("coarse", [replyBlock("r-1", REPLY_TEXT)]);
  return { scroller, reply: replyElement("r-1") };
}

/** 选区位置固定、不跟着滚动走：挂条时补滚要是跑了两遍，scrollTop 就会多出一份。 */
function placeFixed(scroller: HTMLElement, bottom: number, top?: number): void {
  placeSelection(scroller, { bottom, lines: LINES, followScroll: false, ...(top === undefined ? {} : { top }) });
}

/** 手指按住选中整段、松手，等所有计时跑完；返回补滚了多少。 */
function pushedAfterRelease(bottom: number, top?: number): number {
  const { scroller, reply } = mountPhone();
  placeFixed(scroller, bottom, top);
  const target = elementOf(reply, TAIL), finger = { x: 60, y: bottom - 11 };
  press(target, finger);
  changeSelection(() => { selectSpan(reply, "结论。", TAIL); });
  expect(scroller.scrollTop).toBe(START_SCROLL_TOP);
  lift(target, finger);
  wait(1500);
  expectDockedBar(scroller, WHOLE);
  return scroller.scrollTop - START_SCROLL_TOP;
}

it.each([
  { label: "底边正好贴着引用条上沿（完整可见），不补滚", bottom: DOCKED_BOTTOM, pushed: 0 },
  { label: "底边被引用条盖住 1px，补滚到留 8px", bottom: DOCKED_BOTTOM + 1, pushed: 1 + MARGIN },
])("手指松手挂出引用条：选区$label", ({ bottom, pushed }) => {
  expect(pushedAfterRelease(bottom)).toBe(pushed);
});

it("选区被盖住 6px、但整段顶边只离滚动区上沿 10px：只补滚 2px，不切掉选区顶部", () => {
  expect(pushedAfterRelease(DOCKED_BOTTOM + 6, SCROLLER_TOP + MARGIN + 2)).toBe(2);
});

it("没有手指按住时直接挂出引用条：完整可见不动，选区再变到被盖住 1px 才补滚到留 8px", () => {
  const { scroller, reply } = mountPhone();
  placeFixed(scroller, DOCKED_BOTTOM);
  changeSelection(() => { selectSpan(reply, "结论。", "（底部）"); }, 1500);
  expectDockedBar(scroller, "结论。");
  expect(scroller.scrollTop).toBe(START_SCROLL_TOP);
  placeFixed(scroller, DOCKED_BOTTOM + 1);
  changeSelection(() => { selectSpan(reply, "结论。", TAIL); }, 1500);
  expectDockedBar(scroller, WHOLE);
  expect(scroller.scrollTop).toBe(START_SCROLL_TOP + 1 + MARGIN);
});
