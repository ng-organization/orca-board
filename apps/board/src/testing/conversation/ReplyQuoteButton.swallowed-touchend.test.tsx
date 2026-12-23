// @vitest-environment happy-dom
// iPhone 上长按唤出放大镜顺手横滑拖选、或拖动选区把手时，iOS 原生选字会吞掉 touchend 且不补 touchcancel（#1174，照决定第 97、111 条）。
// 这里从不派发 touchend / touchcancel，守：拖选中不抢弹；触点和选区都停稳、静默窗口到期后自己收尾；各种复位；残留计数；跨出单条回复；补滚。
// 静默窗口的毫秒数不焊死：只查停稳 200ms 时还没挂、停稳 800ms 时已挂出。
import { fireEvent } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ownerBlock, replyBlock, replyElement } from "../../conversation/messages/reply-markdown-test-fixture.tsx";
import {
  changeSelection, clearSelection, DOCKED_BOTTOM, elementOf, expectDockedBar, MARGIN, mountReplies, moveFinger, placeSelection, press, queryBar,
  selectSpan, setupQuoteTests, START_SCROLL_TOP, tapQuoteButton, wait, type Point,
} from "./reply-quote-touch-test-fixture.tsx";

const FIRST_TEXT = "**结论。**后文紧跟着写，中间不加空格；全角标点「按住」、（别挡），行吗？中英混排 iOS 27.3 Safari 拖到这里。\n\n次段文字：重新按下长按的那一段。";
const DRAGGED_REST = "后文紧跟着写，中间不加空格；全角标点「按住」、（别挡），行吗？中英混排 iOS 27.3 Safari";
const DRAGGED = `结论。${DRAGGED_REST}`;
/** 拖选 36 步，每步隔 100ms，全程 3.6s，远超静默窗口：拖多久、选区变多少次，每一步都要把静默计时往后推。 */
const DRAG_STEPS = 36;
const DRAG_ENDS = [...Array(DRAG_STEPS).keys()].map((i) => DRAGGED_REST.slice(0, Math.ceil((DRAGGED_REST.length * (i + 1)) / DRAG_STEPS)));
const DRAG_STEP_MS = 100, STILL_SETTLING_MS = 200, SILENCE_EXPIRED_MS = 800;
const FINGER: Point = { x: 80, y: 520 };

setupQuoteTests();
const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
afterEach(() => {
  if (originalVisibility === undefined) Reflect.deleteProperty(document, "visibilityState");
  else Object.defineProperty(document, "visibilityState", originalVisibility);
});

function mountPhone() {
  const env = mountReplies("coarse", [replyBlock("r-1", FIRST_TEXT), replyBlock("r-2", "第二条回复：把手拖过了边界。"), ownerBlock("o-1", "Owner 的追问。")]);
  const reply = replyElement("r-1");
  return { ...env, reply, second: replyElement("r-2"), target: elementOf(reply, "后文"), nextTarget: elementOf(reply, "次段文字") };
}

/** 从「结论。」一路拖到各个终点，每步之后都查引用条没抢先挂出。返回时刚拖完最后一步又过了 100ms。 */
function dragThrough(reply: HTMLElement, ends: readonly string[], onStep: (index: number) => void): void {
  ends.forEach((end, index) => {
    onStep(index);
    changeSelection(() => { selectSpan(reply, "结论。", end); }, DRAG_STEP_MS);
    expect(queryBar(), `手指还在拖（拖到「${end}」），引用条不该抢先挂出`).toBeNull();
  });
}

const DRAG_MODES: readonly { readonly name: string; readonly move: (target: Element, index: number) => void }[] = [
  { name: "照常发 touchmove / pointermove", move: (target, index) => { moveFinger(target, { x: FINGER.x + 4 * index, y: FINGER.y }); } },
  { name: "连 touchmove / pointermove 都不发", move: () => undefined },
];

it.each(DRAG_MODES)("拖选时 iOS $name：拖选中和刚停稳都不挂引用条，静默到期自动挂出，轻触引用带入原样文字并收起", ({ move }) => {
  const { reply, scroller, onQuote, target } = mountPhone();
  press(target, FINGER);
  dragThrough(reply, DRAG_ENDS, (index) => { move(target, index); });
  wait(STILL_SETTLING_MS - DRAG_STEP_MS);
  expect(queryBar(), "停稳才 200ms，静默窗口还没到").toBeNull();
  wait(SILENCE_EXPIRED_MS - STILL_SETTLING_MS);
  tapQuoteButton(expectDockedBar(scroller, DRAGGED));
  expect(onQuote).toHaveBeenCalledTimes(1);
  expect(onQuote).toHaveBeenCalledWith({ text: DRAGGED, fromCode: false });
  expect(queryBar()).toBeNull();
});

function setVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange"));
}

const TOUCH_POINTER = { pointerType: "touch", pointerId: 1, clientX: FINGER.x, clientY: FINGER.y };
const RESETS: readonly { readonly name: string; readonly reset: (target: Element) => void }[] = [
  { name: "触屏 pointerup", reset: (target) => { fireEvent.pointerUp(target, TOUCH_POINTER); } },
  { name: "触屏 pointercancel", reset: (target) => { fireEvent.pointerCancel(target, TOUCH_POINTER); } },
  { name: "窗口 blur", reset: () => { window.dispatchEvent(new Event("blur")); } },
  { name: "切后台再切回", reset: () => { setVisibility("hidden"); setVisibility("visible"); } },
  { name: "清空选区", reset: () => { changeSelection(clearSelection, 0); } },
];

it.each(RESETS)("吞掉 touchend 后经「$name」复位：下一次不按手指选字，过了防抖就弹出引用条，不用等静默窗口", ({ reset }) => {
  const { reply, target } = mountPhone();
  press(target, FINGER);
  dragThrough(reply, DRAG_ENDS.slice(0, 4), () => undefined);
  reset(target);
  // 真人重新选字中间总有一点间隔，仍远在静默窗口之内。
  wait(100);
  changeSelection(() => { selectSpan(reply, "「按住」"); });
  expect(queryBar()?.textContent).toContain("「按住」");
});

/** 没有手指按住时先选中一段，挂出引用条。 */
function showBar(env: ReturnType<typeof mountPhone>): void {
  changeSelection(() => { selectSpan(env.reply, "结论。"); });
  expectDockedBar(env.scroller, "结论。");
}

it("引用条挂着时把手拖出单条回复：引用条收起，静默到期后自愈，后续选字照常按防抖弹出", () => {
  const env = mountPhone();
  showBar(env);
  press(env.target, FINGER);
  moveFinger(env.target, { x: 120, y: FINGER.y });
  changeSelection(() => { selectSpan(env.reply, "结论。", "后文"); }, 80);
  moveFinger(env.target, { x: 180, y: FINGER.y });
  changeSelection(() => {
    const sel = document.getSelection();
    sel?.extend(elementOf(env.second, "第二条回复").firstChild ?? env.second, 4);
  });
  expect(queryBar(), "跨出单条回复后引用条应收起").toBeNull();
  wait(400);
  expect(queryBar()).toBeNull();
  changeSelection(() => { selectSpan(env.second, "第二条回复"); });
  expectDockedBar(env.scroller, "第二条回复");
});

it("引用条挂着时把手跨段拖进底部遮挡区：拖动期间不补滚，静默到期后只补滚一次", () => {
  const env = mountPhone();
  // 选区位置固定，补滚要是执行两遍，scrollTop 就会多出一份。
  placeSelection(env.scroller, { bottom: DOCKED_BOTTOM - 40, followScroll: false });
  showBar(env);
  press(env.target, FINGER);
  placeSelection(env.scroller, { bottom: DOCKED_BOTTOM - 10, followScroll: false });
  moveFinger(env.target, { x: 110, y: 560 });
  changeSelection(() => { selectSpan(env.reply, "结论。", "后文"); }, 100);
  placeSelection(env.scroller, { bottom: DOCKED_BOTTOM + 6, followScroll: false });
  moveFinger(env.target, { x: 150, y: 585 });
  changeSelection(() => { selectSpan(env.reply, "结论。", "次段文字"); });
  expect(env.scroller.scrollTop, "静默窗口没到之前不该补滚").toBe(START_SCROLL_TOP);
  wait(400);
  expect(env.scroller.scrollTop).toBe(START_SCROLL_TOP + 6 + MARGIN);
  expectDockedBar(env.scroller, DRAGGED);
  expect(document.getSelection()?.toString()).toContain("次段文字");
});

it("上一轮残留 1 次选区计数，新的手指按下会清掉：只长按选词不抢弹，拖动停稳后才挂出", () => {
  const { reply, scroller, target, nextTarget } = mountPhone();
  press(target, FINGER, 31);
  changeSelection(() => { selectSpan(reply, "结论。"); }, 700);
  expect(queryBar()).toBeNull();
  press(nextTarget, { x: 96, y: 510 }, 32);
  changeSelection(() => { selectSpan(reply, "次段"); }, 1000);
  expect(queryBar(), "按住单词没拖动，不该抢弹").toBeNull();
  moveFinger(nextTarget, { x: 160, y: 510 }, 32);
  changeSelection(() => { selectSpan(reply, "次段文字：重新"); });
  expect(queryBar()).toBeNull();
  wait(500);
  expectDockedBar(scroller, "次段文字：重新");
});

it("引用条挂着时按下新段落，旧选区随后异步折叠：只收起旧条，仍算按住，长按和拖选全程不抢弹", () => {
  const env = mountPhone();
  const { reply, nextTarget } = env;
  showBar(env);
  press(nextTarget, FINGER);
  wait(20);
  expect(queryBar()).not.toBeNull();
  changeSelection(clearSelection, 30);
  expect(queryBar(), "旧选区折叠后旧引用条应立即收起").toBeNull();
  wait(450);
  changeSelection(() => { selectSpan(reply, "次段"); }, 600);
  expect(queryBar()).toBeNull();
  for (const end of ["文字", "重新", "按下", "长按"]) {
    moveFinger(nextTarget, { x: FINGER.x + 40, y: FINGER.y });
    changeSelection(() => { selectSpan(reply, "次段", end); }, DRAG_STEP_MS);
    expect(queryBar(), "拖选进行中不该抢弹").toBeNull();
  }
  wait(500);
  expectDockedBar(env.scroller, "次段文字：重新按下长按");
});
