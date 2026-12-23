// @vitest-environment happy-dom
// iPhone 上手指按在滚动区最底约 57px（底部引用条挂出后会盖住的那一截）长按选字（#871，照决定第 97、111 条）：
// 按住期间不挂引用条、不改滚动位置；手指全部抬起后一帧内才挂出；抬起前选区已经没了的，抬起后不挂。
// 补滚多少见 ReplyQuoteButton.scroll-margin.test.tsx；iOS 吞掉 touchend 见 ReplyQuoteButton.swallowed-touchend.test.tsx。
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ownerBlock, replyBlock, replyElement } from "../../conversation/messages/reply-markdown-test-fixture.tsx";
import {
  changeSelection, clearSelection, DEBOUNCE_PASSED_MS, DOCKED_BOTTOM, elementOf, expectDockedBar, FULL_BOTTOM, lift, mountReplies, moveFinger,
  ONE_FRAME_MS, placeSelection, press, queryBar, selectSpan, setRange, setupQuoteTests, START_SCROLL_TOP, tapQuoteButton, wait, type Point,
} from "./reply-quote-touch-test-fixture.tsx";

/** 长段落：预览和引用都要一字不少。 */
const REST = "后文紧跟着写，中间不加空格；全角标点「按住」、（别挡），行吗？可以！……中英混排 iOS 27.3 Safari 上长按这一整段：系统先画出选区和拖动把手，再弹出编辑菜单；这时底部引用条要是抢先挂出来，把滚动区顶矮一截，手指底下的字就换成了别的段落，选区会一路跨段延伸，菜单也跟着消失。所以要等手指全部抬起，松手才挂引用条。";
const REPLY_TEXT = `**结论。**${REST}`;
const TAIL = "松手才挂引用条。";
const WHOLE = `结论。${REST}`;
/** 落在挂条后会被盖住的最底一截里；选区底边比手指低 10px。 */
const FINGER: Point = { x: 80, y: FULL_BOTTOM - 15 };
const SECOND_FINGER: Point = { x: 260, y: FULL_BOTTOM - 30 };
/** iOS 在 touchend 之后多久按手指最后的位置收尾长按选区（模拟器实测最早 2ms）。 */
const IOS_GESTURE_END_MS = 2;
/** 引用条没挂出来，滚动位置也没动。 */
const UNTOUCHED = { bar: false, scrollTop: START_SCROLL_TOP };

setupQuoteTests();
afterEach(() => { document.querySelector('[data-testid="message-composer"]')?.remove(); });

function mountPhone() {
  const env = mountReplies("coarse", [ownerBlock("o-1", "Owner 的提问，不在 AI 回复里。"), replyBlock("r-1", REPLY_TEXT)]);
  placeSelection(env.scroller, { bottom: FINGER.y + 10, lines: 5 });
  const reply = replyElement("r-1");
  const now = () => ({ bar: queryBar() !== null, scrollTop: env.scroller.scrollTop });
  return { ...env, reply, target: elementOf(reply, "后文"), now };
}

it("按住过了防抖、继续拖选都不挂引用条不改滚动位置，全部抬起后一帧内挂出；按住引用按钮不闪退，松手照常引用并收起", () => {
  const { reply, scroller, onQuote, target, now } = mountPhone();
  press(target, FINGER);
  changeSelection(() => { selectSpan(reply, "结论。"); });
  expect(now()).toEqual(UNTOUCHED);
  wait(1000);
  expect(now()).toEqual(UNTOUCHED);
  const dragged = { x: FINGER.x + 120, y: FINGER.y };
  moveFinger(target, dragged);
  changeSelection(() => { selectSpan(reply, "结论。", TAIL); });
  expect(now()).toEqual(UNTOUCHED);

  lift(target, dragged);
  wait(ONE_FRAME_MS);
  const button = expectDockedBar(scroller, WHOLE);
  wait(1500);
  tapQuoteButton(button, 1000);
  expect(onQuote).toHaveBeenCalledTimes(1);
  expect(onQuote).toHaveBeenCalledWith({ text: WHOLE, fromCode: false });
  expect(queryBar()).toBeNull();
});

// 模拟器实测：引用条要是在 touchend 后马上挂出、盖住手指落点，iOS 收尾时会把选区终点挪到引用条后面的输入框，选区一路跨段延伸。
it("松手后 iOS 收尾长按选区时，手指没被刚挂出的引用条盖住：引用条留着，选区还是那个词", () => {
  const { reply, scroller, target } = mountPhone();
  const composer = document.createElement("div");
  composer.setAttribute("data-testid", "message-composer");
  composer.append(document.createElement("textarea"));
  document.body.append(composer);
  press(target, FINGER);
  changeSelection(() => { selectSpan(reply, "Safari"); }, 1500);
  lift(target, FINGER);
  wait(IOS_GESTURE_END_MS);
  if (queryBar() !== null && FINGER.y >= DOCKED_BOTTOM) changeSelection(() => { document.getSelection()?.extend(composer, 0); }, 0);
  wait(1500);
  expect(document.getSelection()?.toString()).toBe("Safari");
  expectDockedBar(scroller, "Safari");
});

it("两指按住时只抬起一指不挂引用条，最后一指抬起才挂出", () => {
  const { reply, scroller, target, now } = mountPhone();
  press(target, FINGER);
  press(target, SECOND_FINGER, 2, [FINGER]);
  changeSelection(() => { selectSpan(reply, "结论。", TAIL); });
  expect(now()).toEqual(UNTOUCHED);
  lift(target, FINGER, { remaining: [SECOND_FINGER] });
  wait(1000);
  expect(now()).toEqual(UNTOUCHED);
  lift(target, SECOND_FINGER, { id: 2 });
  wait(ONE_FRAME_MS);
  expectDockedBar(scroller, WHOLE);
});

it("按住期间系统 cancel 触摸，按全部抬起算，挂出引用条", () => {
  const { reply, scroller, target, now } = mountPhone();
  press(target, FINGER);
  changeSelection(() => { selectSpan(reply, "结论。", TAIL); });
  expect(now()).toEqual(UNTOUCHED);
  lift(target, FINGER, { cancel: true });
  wait(ONE_FRAME_MS);
  expectDockedBar(scroller, WHOLE);
});

it("按住期间选区闪空又马上重选，仍算按住：不挂引用条，松手后才挂出", () => {
  const { reply, scroller, target, now } = mountPhone();
  press(target, FINGER);
  changeSelection(() => { selectSpan(reply, "结论。"); });
  changeSelection(() => {
    clearSelection();
    document.dispatchEvent(new Event("selectionchange"));
    selectSpan(reply, "结论。", TAIL);
  });
  expect(now()).toEqual(UNTOUCHED);
  lift(target, FINGER);
  wait(ONE_FRAME_MS);
  expectDockedBar(scroller, WHOLE);
});

it("只有 touchstart / touchend、没有 pointer 事件时，同样按住不挂、抬起才挂", () => {
  const { reply, scroller, target, now } = mountPhone();
  const touch = { identifier: 1, clientX: FINGER.x, clientY: FINGER.y };
  act(() => { fireEvent.touchStart(target, { touches: [touch], changedTouches: [touch] }); });
  changeSelection(() => { selectSpan(reply, "Safari"); });
  expect(now()).toEqual(UNTOUCHED);
  act(() => { fireEvent.touchEnd(target, { touches: [], changedTouches: [touch] }); });
  wait(ONE_FRAME_MS);
  expectDockedBar(scroller, "Safari");
});

it.each([
  { label: "折叠成光标", lose: (reply: HTMLElement) => { const node = elementOf(reply, "后文").lastChild ?? reply; setRange(node, 1, node, 1); } },
  { label: "清空", lose: clearSelection },
  { label: "移到 Owner 的提问里", lose: () => { selectSpan(screen.getByTestId("block-owner-o-1"), "Owner 的提问"); } },
])("手指抬起前选区已$label，抬起后不挂引用条、不改滚动位置", ({ lose }) => {
  const { reply, target, now } = mountPhone();
  press(target, FINGER);
  changeSelection(() => { selectSpan(reply, "结论。"); });
  changeSelection(() => { lose(reply); });
  lift(target, FINGER);
  wait(1500);
  expect(now()).toEqual(UNTOUCHED);
});

it("先前的触摸已全部抬起，之后的选区变化照旧等 150ms 防抖才挂出引用条", () => {
  const { reply, scroller, target } = mountPhone();
  press(target, FINGER);
  lift(target, FINGER);
  wait(1000);
  changeSelection(() => { selectSpan(reply, "结论。", TAIL); }, 100);
  expect(queryBar()).toBeNull();
  wait(DEBOUNCE_PASSED_MS - 100);
  expectDockedBar(scroller, WHOLE);
});
