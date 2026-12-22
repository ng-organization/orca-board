// @vitest-environment happy-dom
// 验收测试：#871。iPhone 上手指按在滚动区最底约 57px（底部引用条挂出后会盖住的那一截）长按选字时，
// 按住期间不挂底部引用条、不改滚动位置；手指全部抬起后才挂出，被盖住的选区再补滚让位（照决定第 97、111 条）。
// 标准1：触屏按住（含过了 150ms 防抖、继续拖选、多指没全抬起）不挂 reply-quote-bar、不改 scrollTop；
//        全部抬起（touchend / touchcancel 且 touches 为空）后一帧内挂出滚动区外的 shrink-0 引用条，
//        轻触引用按钮照常引用并收起；抬起前选区已折叠、清空或移出 AI 回复的，抬起后不挂。
// 标准2：松手挂条后滚动区缩高 57px：选区被盖住就补滚到留 8px（受顶部保护），仍完整可见就不动 scrollTop；
//        已挂出后再按住、轻点选区或按住引用按钮本身，引用条不闪退；没有手指按住时的选区变化照旧按防抖挂出。
// 标准3：pointer: fine 下浮层照旧贴在选区右下（fixed）、不出底部引用条、不改 scrollTop、点了照常引用。
// 标准4（iOS 系统编辑菜单、选区是否跨段延伸）happy-dom 测不了，留给判单时在 iOS 27.3 Safari 模拟器实测。
// 回复走真实的对话列表和 Markdown 排版。版面 happy-dom 量不出来，用桩：滚动区可视区 56–636；
// 页面上一有 reply-quote-bar，滚动区底边就缩到 579（引用条是滚动区外的 shrink-0 一行，挂出来把滚动区顶矮 57px）。
// 选区位置跟着 scrollTop 走：补滚多少，选区就往上移多少。
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { findTextNode, getQuoteButton, pressQuoteButton, selectSubstring, setSelection } from "../../conversation/messages/quote-selection-test-fixture.tsx";
import { ownerBlock, renderConversation, replyBlock, replyElement } from "../../conversation/messages/reply-markdown-test-fixture.tsx";

const BAR = "reply-quote-bar", REPLY_ID = "r-871", OWNER_ID = "o-871";
/** 滚动区可视区上沿、高度，以及引用条挂出来把它顶矮的高度。 */
const SCROLLER_TOP = 56, SCROLLER_HEIGHT = 580, BAR_HEIGHT = 57;
const FULL_BOTTOM = SCROLLER_TOP + SCROLLER_HEIGHT;
const DOCKED_BOTTOM = FULL_BOTTOM - BAR_HEIGHT;
const START_SCROLL_TOP = 120;
const LINE_HEIGHT = 22, LINE_LEFT = 16, LINE_WIDTH = 358, LAST_LINE_WIDTH = 150, MARGIN = 8;
const DEBOUNCE_PASSED_MS = 200, ONE_FRAME_MS = 80;

type Point = { readonly x: number; readonly y: number };
/** 手指落点：在挂条后会被盖住的最底 57px 里；选区最后一行底边默认比手指低 10px。 */
const FINGER: Point = { x: 80, y: FULL_BOTTOM - 20 };
const SELECTION_BOTTOM = FINGER.y + 10;
const SECOND_FINGER: Point = { x: 260, y: FULL_BOTTOM - 30 };
const ON_BAR: Point = { x: 120, y: DOCKED_BOTTOM + 28 };

const LONG_PARAGRAPH = "长段落：手指按在消息最底下那一截长按选字，系统会先画出选区和拖动把手，再弹出编辑菜单；" +
  "如果这时底部引用条抢先挂出来，把滚动区顶矮一截，手指底下的文字就换成了别的段落，选区会一路跨段延伸，菜单也跟着消失。所以要等手指全部抬起再挂引用条，挂出来以后被盖住的选区再往上让一让。";

const REPLY_TEXT = [
  "**结论。**后文紧跟着写，中间不加空格。",
  "全角标点：「按住」、（别挡）；行吗？可以！……",
  "中英混排：iOS 27.3 Safari 上 touchend 之后才挂 shrink-0 引用条。",
  LONG_PARAGRAPH,
].join("\n\n");

interface Sample {
  readonly name: string;
  /** 选区占几行（最后一行贴在给定的底边上）。 */
  readonly lines: number;
  /** 手指落在这几个字上，系统长按先选中它们。 */
  readonly anchor: string;
  /** 按住拖动把手后的整段选区，返回选中的字。 */
  readonly drag: (reply: HTMLElement) => string;
}

function selectRun(root: HTMLElement, sub: string): string {
  selectSubstring(findTextNode(root, sub), sub);
  return sub;
}

function selectWholeNode(node: Text): string {
  setSelection(node, 0, node, node.data.length);
  return node.data;
}

const BOLD: Sample = {
  name: "中文不加空格的加粗 **结论。**后文", lines: 1, anchor: "结论",
  drag: (reply) => {
    expect(Array.from(reply.querySelectorAll("strong"), (el) => el.textContent)).toContain("结论。");
    const after = findTextNode(reply, "后文紧跟着");
    setSelection(findTextNode(reply, "结论。"), 0, after, after.data.indexOf("后文") + 2);
    return "结论。后文";
  },
};
const PUNCT: Sample = { name: "全角标点", lines: 1, anchor: "「按住」", drag: (reply) => selectRun(reply, "「按住」、（别挡）；行吗？可以！") };
const MIXED: Sample = { name: "中英混排", lines: 1, anchor: "Safari", drag: (reply) => selectRun(reply, "iOS 27.3 Safari 上 touchend 之后才挂 shrink-0 引用条") };
const LONG: Sample = { name: "长段落（整段跨 5 行）", lines: 5, anchor: "长段落", drag: (reply) => selectWholeNode(findTextNode(reply, "长段落")) };
const SAMPLES: readonly Sample[] = [BOLD, PUNCT, MIXED, LONG];

const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");

beforeEach(() => { vi.useFakeTimers(); });

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (originalMatchMedia !== undefined) Object.defineProperty(window, "matchMedia", originalMatchMedia);
});

function setPointer(kind: "coarse" | "fine"): void {
  const wanted = `(pointer: ${kind})`;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (media: string) => ({ media, matches: media === wanted, addEventListener: () => undefined, removeEventListener: () => undefined }),
  });
}

/** 渲染「Owner 提问 + 一条 AI 回复」；滚动区停在 scrollTop=120，可视底边随页面上有没有引用条在 636 / 579 之间变。 */
function mountReply(pointer: "coarse" | "fine") {
  setPointer(pointer);
  const { onQuote } = renderConversation([ownerBlock(OWNER_ID, "Owner 的提问，不在 AI 回复里。"), replyBlock(REPLY_ID, REPLY_TEXT)]);
  const scroller = screen.getByTestId("conversation-scroll");
  const barMounted = (): boolean => document.querySelector(`[data-testid="${BAR}"]`) !== null;
  const rect = (): DOMRect => new DOMRect(0, SCROLLER_TOP, 390, barMounted() ? SCROLLER_HEIGHT - BAR_HEIGHT : SCROLLER_HEIGHT);
  Object.defineProperty(scroller, "getBoundingClientRect", { configurable: true, value: rect });
  scroller.scrollTop = START_SCROLL_TOP;
  return { reply: replyElement(REPLY_ID), scroller, onQuote };
}

/** 选区最后一行底边在 bottom（scrollTop=120 时），整段从 top 起；scrollTop 每多 1px，选区就往上移 1px。 */
function placeSelection(scroller: HTMLElement, lines: number, bottom: number, top: number = bottom - LINE_HEIGHT * lines): void {
  const shift = (): number => scroller.scrollTop - START_SCROLL_TOP;
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(LINE_LEFT, top - shift(), LINE_WIDTH, bottom - top));
  vi.spyOn(Range.prototype, "getClientRects").mockImplementation(() => {
    const rects = [...Array(lines).keys()].map((i) =>
      new DOMRect(LINE_LEFT, bottom - LINE_HEIGHT * (lines - i) - shift(), i === lines - 1 ? LAST_LINE_WIDTH : LINE_WIDTH, LINE_HEIGHT));
    return Object.assign(rects, { item: (i: number) => rects[i] ?? null });
  });
}

const anchorElement = (reply: HTMLElement, sample: Sample): Element => findTextNode(reply, sample.anchor).parentElement ?? reply;

const touchAt = (p: Point, id: number) => ({ identifier: id, clientX: p.x, clientY: p.y });

/** 一根手指按下（iOS Safari 次序：pointerdown 在前，touchstart 在后）；others 是已经按在屏上的手指。 */
function press(target: Element, p: Point, id = 1, others: readonly Point[] = []): void {
  act(() => {
    fireEvent.pointerDown(target, { pointerType: "touch", pointerId: id, isPrimary: id === 1, clientX: p.x, clientY: p.y });
    fireEvent.touchStart(target, { touches: [...others.map((o, i) => touchAt(o, i + 1)), touchAt(p, id)], changedTouches: [touchAt(p, id)] });
  });
}

function moveFinger(target: Element, p: Point): void {
  act(() => {
    fireEvent.pointerMove(target, { pointerType: "touch", pointerId: 1, clientX: p.x, clientY: p.y });
    fireEvent.touchMove(target, { touches: [touchAt(p, 1)], changedTouches: [touchAt(p, 1)] });
  });
}

/** 一根手指抬起（或被系统 cancel）；remaining 是还按在屏上的手指（空 = 全部抬起）。 */
function lift(target: Element, p: Point, opts: { readonly id?: number; readonly remaining?: readonly Point[]; readonly cancel?: boolean } = {}): void {
  const id = opts.id ?? 1;
  const cancel = opts.cancel === true;
  const touch = { touches: (opts.remaining ?? []).map((o) => touchAt(o, id + 1)), changedTouches: [touchAt(p, id)] };
  act(() => {
    fireEvent[cancel ? "pointerCancel" : "pointerUp"](target, { pointerType: "touch", pointerId: id, clientX: p.x, clientY: p.y });
    fireEvent[cancel ? "touchCancel" : "touchEnd"](target, touch);
  });
}

function notifySelection(advanceMs = DEBOUNCE_PASSED_MS): void {
  act(() => { document.dispatchEvent(new Event("selectionchange")); vi.advanceTimersByTime(advanceMs); });
}

const wait = (ms: number): void => { act(() => { vi.advanceTimersByTime(ms); }); };

/** 手指在 finger 处按下并长按选中 anchor，过了防抖。手指还没抬。 */
function pressAndSelect(reply: HTMLElement, sample: Sample, finger: Point): Element {
  const target = anchorElement(reply, sample);
  press(target, finger);
  selectRun(reply, sample.anchor);
  notifySelection();
  return target;
}

/** 按住、选中、拖到整段、全部抬起，再过一帧。返回选中的字。 */
function holdSelectRelease(reply: HTMLElement, sample: Sample, finger: Point): string {
  const target = pressAndSelect(reply, sample, finger);
  const text = sample.drag(reply);
  notifySelection();
  lift(target, finger);
  wait(ONE_FRAME_MS);
  return text;
}

function expectNothingYet(scroller: HTMLElement): void {
  expect(screen.queryByTestId(BAR)).toBeNull();
  expect(scroller.scrollTop).toBe(START_SCROLL_TOP);
}

/** 引用条挂在滚动区外、滚动区后面，是 shrink-0 一行，预览里有选中的字。 */
function expectDockedBar(scroller: HTMLElement, text: string): HTMLElement {
  const bar = screen.getByTestId(BAR);
  expect(scroller.contains(bar)).toBe(false);
  expect(scroller.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(bar.className).toContain("shrink-0");
  expect(bar.className).not.toMatch(/\b(?:absolute|fixed|sticky)\b/u);
  expect(within(bar).getByRole("button").textContent).toContain(text);
  return bar;
}

// ---- 标准1：按住期间不挂条，全部抬起后才挂 ----

it.each(SAMPLES)("#871 标准1 触屏在最底 57px 内长按选中$name：按住过了防抖、继续拖选都不挂引用条不改 scrollTop，全部抬起后一帧内挂出，轻触引用照常引用并收起", (sample) => {
  const { reply, scroller, onQuote } = mountReply("coarse");
  placeSelection(scroller, sample.lines, SELECTION_BOTTOM);
  const target = pressAndSelect(reply, sample, FINGER);
  expectNothingYet(scroller);
  wait(1000);
  expectNothingYet(scroller);
  const dragged = { x: FINGER.x + 120, y: FINGER.y };
  moveFinger(target, dragged);
  const text = sample.drag(reply);
  notifySelection();
  expectNothingYet(scroller);

  lift(target, dragged);
  wait(ONE_FRAME_MS);
  const button = within(expectDockedBar(scroller, text)).getByRole("button");
  wait(1500);
  press(button, ON_BAR);
  lift(button, ON_BAR);
  act(() => { fireEvent.click(button); });
  expect(onQuote).toHaveBeenCalledTimes(1);
  expect(onQuote).toHaveBeenCalledWith({ text, fromCode: false });
  expect(screen.queryByTestId(BAR)).toBeNull();
});

it("#871 标准1 两指按住时只抬起一指（touches 还剩一个）不挂引用条，最后一指抬起才挂出", () => {
  const { reply, scroller } = mountReply("coarse");
  placeSelection(scroller, BOLD.lines, SELECTION_BOTTOM);
  const target = anchorElement(reply, BOLD);
  press(target, FINGER, 1);
  press(target, SECOND_FINGER, 2, [FINGER]);
  const text = BOLD.drag(reply);
  notifySelection();
  expectNothingYet(scroller);
  lift(target, FINGER, { id: 1, remaining: [SECOND_FINGER] });
  wait(1000);
  expect(screen.queryByTestId(BAR)).toBeNull();
  expect(scroller.scrollTop).toBe(START_SCROLL_TOP);
  lift(target, SECOND_FINGER, { id: 2 });
  wait(ONE_FRAME_MS);
  expectDockedBar(scroller, text);
});

it("#871 标准1 按住期间系统发 touchcancel 且 touches 为空时按全部抬起算，挂出引用条", () => {
  const { reply, scroller } = mountReply("coarse");
  placeSelection(scroller, MIXED.lines, SELECTION_BOTTOM);
  const target = pressAndSelect(reply, MIXED, FINGER);
  const text = MIXED.drag(reply);
  notifySelection();
  expect(screen.queryByTestId(BAR)).toBeNull();
  lift(target, FINGER, { cancel: true });
  wait(ONE_FRAME_MS);
  expectDockedBar(scroller, text);
});

const LOST_SELECTIONS = [
  { label: "折叠成光标", apply: (reply: HTMLElement) => { const node = findTextNode(reply, "结论。"); setSelection(node, 1, node, 1); } },
  { label: "清空", apply: () => { document.getSelection()?.removeAllRanges(); } },
  { label: "移出 AI 回复（落到 Owner 提问里）", apply: () => { selectRun(screen.getByTestId(`block-owner-${OWNER_ID}`), "Owner 的提问"); } },
] as const;

it.each(LOST_SELECTIONS)("#871 标准1 手指抬起前选区已$label，抬起后不挂引用条、不改 scrollTop", ({ apply }) => {
  const { reply, scroller } = mountReply("coarse");
  placeSelection(scroller, BOLD.lines, SELECTION_BOTTOM);
  const target = pressAndSelect(reply, BOLD, FINGER);
  expectNothingYet(scroller);
  act(() => { apply(reply); });
  notifySelection();
  lift(target, FINGER);
  wait(1500);
  expect(screen.queryByTestId(BAR)).toBeNull();
  expect(scroller.scrollTop).toBe(START_SCROLL_TOP);
});

// ---- 标准2：松手挂条后的补滚让位、已挂出后的重触稳定 ----

const RELEASE_CASES = [
  { label: "刚超出缩高后的底边 1px（被盖住）", bottom: DOCKED_BOTTOM + 1, pushed: 1 + MARGIN },
  { label: "在最底 57px 里、离原底边 10px（被盖住）", bottom: FULL_BOTTOM - 10, pushed: FULL_BOTTOM - 10 - DOCKED_BOTTOM + MARGIN },
  { label: "正好贴着缩高后的底边（仍完整可见）", bottom: DOCKED_BOTTOM, pushed: 0 },
  { label: "离缩高后的底边 3px（仍完整可见）", bottom: DOCKED_BOTTOM - 3, pushed: 0 },
] as const;
const RELEASE_MATRIX = SAMPLES.flatMap((sample) => RELEASE_CASES.map((c) => ({ ...c, sample, name: sample.name })));

it.each(RELEASE_MATRIX)("#871 标准2 $name 选区底边$label，松手挂条缩高后 scrollTop 补滚 $pushed px（被盖住留 8px，完整可见不动）", ({ sample, bottom, pushed }) => {
  const { reply, scroller } = mountReply("coarse");
  placeSelection(scroller, sample.lines, bottom);
  const text = holdSelectRelease(reply, sample, { x: FINGER.x, y: bottom - LINE_HEIGHT / 2 });
  wait(1500);
  expectDockedBar(scroller, text);
  expect(scroller.scrollTop).toBe(START_SCROLL_TOP + pushed);
});

it("#871 标准2 长段落被盖住但整段顶部只离滚动区上沿 10px，松手补滚受顶部保护、不切掉选区顶边", () => {
  const { reply, scroller } = mountReply("coarse");
  const selectionTop = SCROLLER_TOP + 10;
  placeSelection(scroller, LONG.lines, SELECTION_BOTTOM, selectionTop);
  const text = holdSelectRelease(reply, LONG, FINGER);
  wait(1500);
  expectDockedBar(scroller, text);
  const pushed = scroller.scrollTop - START_SCROLL_TOP;
  expect(pushed).toBeGreaterThan(0);
  expect(selectionTop - pushed).toBeGreaterThanOrEqual(SCROLLER_TOP + MARGIN);
});

it("#871 标准2 引用条挂出后再用手指按住、轻点仍有效的选区（重唤系统编辑菜单），引用条不闪退", () => {
  const { reply, scroller } = mountReply("coarse");
  const onSelection = { x: FINGER.x, y: DOCKED_BOTTOM - 50 };
  placeSelection(scroller, PUNCT.lines, DOCKED_BOTTOM - 40);
  const text = holdSelectRelease(reply, PUNCT, onSelection);
  const bar = expectDockedBar(scroller, text);
  const target = anchorElement(reply, PUNCT);
  press(target, onSelection);
  wait(1000);
  expect(screen.queryByTestId(BAR)).toBe(bar);
  lift(target, onSelection);
  act(() => { fireEvent.mouseDown(target); fireEvent.mouseUp(target); fireEvent.click(target); });
  wait(1500);
  expect(document.getSelection()?.toString()).toBe(text);
  expect(screen.queryByTestId(BAR)).toBe(bar);
  expect(within(bar).getByRole("button").textContent).toContain(text);
});

it("#871 标准2 引用条挂出后手指按住引用按钮本身，引用条不闪退；松手轻触照常引用并收起", () => {
  const { reply, scroller, onQuote } = mountReply("coarse");
  placeSelection(scroller, MIXED.lines, SELECTION_BOTTOM);
  const text = holdSelectRelease(reply, MIXED, FINGER);
  wait(1500);
  const bar = expectDockedBar(scroller, text);
  const button = within(bar).getByRole("button");
  press(button, ON_BAR);
  wait(1000);
  expect(screen.queryByTestId(BAR)).toBe(bar);
  lift(button, ON_BAR);
  act(() => { fireEvent.click(button); });
  expect(onQuote).toHaveBeenCalledWith({ text, fromCode: false });
  expect(screen.queryByTestId(BAR)).toBeNull();
});

it("#871 标准2 没有手指按住时（先前的触摸已全部抬起）选区变化照旧按 150ms 防抖挂出引用条", () => {
  const { reply, scroller } = mountReply("coarse");
  placeSelection(scroller, LONG.lines, DOCKED_BOTTOM - 40);
  const target = anchorElement(reply, LONG);
  press(target, FINGER);
  lift(target, FINGER);
  wait(1000);
  const text = LONG.drag(reply);
  notifySelection(100);
  expect(screen.queryByTestId(BAR)).toBeNull();
  wait(100);
  expectDockedBar(scroller, text);
});

// ---- 标准3：电脑鼠标模式不受影响 ----

it.each(SAMPLES)("#871 标准3 电脑鼠标模式（pointer: fine）在滚动区最底一截拖选$name：浮层照旧贴在选区右下（fixed）、不出底部引用条、不改 scrollTop、点了照常引用", (sample) => {
  const { reply, scroller, onQuote } = mountReply("fine");
  placeSelection(scroller, sample.lines, SELECTION_BOTTOM);
  const target = anchorElement(reply, sample);
  const mouse = { pointerType: "mouse", clientX: FINGER.x, clientY: FINGER.y };
  act(() => { fireEvent.pointerDown(target, mouse); fireEvent.mouseDown(target, mouse); });
  const text = sample.drag(reply);
  act(() => { document.dispatchEvent(new Event("selectionchange")); fireEvent.pointerUp(target, mouse); fireEvent.mouseUp(target, mouse); });
  wait(1500);

  expect(screen.queryByTestId(BAR)).toBeNull();
  const pill = getQuoteButton();
  expect(pill.className).toContain("fixed");
  expect(pill.style.top).toBe(`${String(SELECTION_BOTTOM + MARGIN)}px`);
  expect(pill.style.left).toBe(`${String(LINE_LEFT + LAST_LINE_WIDTH + MARGIN)}px`);
  expect(scroller.scrollTop).toBe(START_SCROLL_TOP);
  pressQuoteButton(pill);
  expect(onQuote).toHaveBeenCalledTimes(1);
  expect(onQuote).toHaveBeenCalledWith({ text, fromCode: false });
});
