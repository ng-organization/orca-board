// @vitest-environment happy-dom
// 验收测试：#870。对话贴底、用户在消息区里选着字时，AI 出字 / 内容更新 / 工作状态变化不能改滚动位置（会把字拖走、收起系统拷贝菜单），
// 改为出现有的「有新消息」胶囊：
// 标准1 有未折叠非空选区时追加、流式更新、isWorking 变化都不改 scrollTop 并出胶囊（触屏与电脑一致）；用户发送（强制滚底）照旧贴底并收起胶囊。
// 标准2 点胶囊滚到最底并收起胶囊。
// 标准3 选区折叠 / 清空 / 移出消息区后，仍在底部附近就自动滚到最底并收起胶囊；期间手动往上滚走则不拉回、胶囊保留。
// 标准4 无选区、折叠光标或选区在消息区外时照旧贴底、不出胶囊。
// 标准5（iOS 模拟器系统编辑菜单是否保留）留给判单阶段实测，这里不覆盖。
// 每次触发后都把计时（含 requestAnimationFrame）往前推一段、补发真浏览器会发的 scroll 事件，再看结果；不卡实现是同步还是稍后执行。
import { cleanup, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { findTextNode, setSelection } from "../../conversation/messages/quote-selection-test-fixture.tsx";
import {
  AT_BOTTOM_SCROLL_TOP_PX,
  GROWTH_PX,
  clearSelection,
  mockPointer,
  mountConversation,
  queryPill,
  selectInReply,
  selectionChanged,
  tapPill,
  type AgentStatus,
  type ConversationScrollView,
  type Pointer,
  type SelectionPick,
  type TriggerKey,
} from "./conversation-scroll-selection-test-fixture.tsx";

const LONG_PARAGRAPH = "这是一段很长的说明文字，用来覆盖长段落选区的情况 long paragraph coverage。".repeat(12);
const REPLY_TEXT = `**结论。**后文继续说明，全角标点「引号」、《书名》；以及中英混排 mixed English 内容。\n\n${LONG_PARAGRAPH}`;
const OUTSIDE_TEXT = "消息区外的文字 outside text";
const USER_SCROLLED_UP_TOP_PX = 40;
const POINTERS: readonly Pointer[] = ["coarse", "fine"];

const BOLD_PICK: SelectionPick = {
  label: "中文不加空格的加粗 **结论。**后文",
  startNode: "结论。", startText: "结论", endNode: "后文继续", endText: "后文", expected: "结论。后文",
};
const SELECTION_PICKS: readonly SelectionPick[] = [
  BOLD_PICK,
  { label: "全角标点", startNode: "「引号」", startText: "「引号」", endNode: "「引号」", endText: "《书名》；", expected: "「引号」、《书名》；" },
  { label: "中英混排", startNode: "中英混排", startText: "中英混排", endNode: "中英混排", endText: "mixed English", expected: "中英混排 mixed English" },
  { label: "长段落", startNode: "这是一段很长", startText: "这是一段很长", endNode: "这是一段很长", endText: "coverage。", expected: LONG_PARAGRAPH },
];

function mount(initialStatus: AgentStatus): ConversationScrollView {
  return mountConversation({ initialStatus, replyText: REPLY_TEXT, outsideText: OUTSIDE_TEXT });
}

function collapseInReply(): void {
  const node = findTextNode(screen.getByTestId("block-assistant-b-r1"), "后文继续");
  setSelection(node, 2, node, 2);
}

function selectOutsideMessages(): void {
  const node = findTextNode(screen.getByTestId("outside-para"), "消息区外");
  setSelection(node, 0, node, 5);
}

const TRIGGERS: readonly { readonly key: TriggerKey; readonly label: string; readonly startStatus: AgentStatus }[] = [
  { key: "append", label: "AI 追加新消息（liveAppendVersion 递增）", startStatus: "working" },
  { key: "stream", label: "流式更新同一条消息内容（liveContentVersion 递增）", startStatus: "working" },
  { key: "working", label: "isWorking 变化", startStatus: "idle" },
];
const TRIGGER_CASES = POINTERS.flatMap((pointer) => TRIGGERS.map((trigger) => ({ pointer, ...trigger })));
const PICK_CASES = POINTERS.flatMap((pointer) => SELECTION_PICKS.map((pick) => ({ pointer, pick, label: pick.label })));
const RELEASE_CASES = POINTERS.flatMap((pointer) => [
  { pointer, label: "选区清空", release: clearSelection },
  { pointer, label: "选区折叠成光标", release: collapseInReply },
  { pointer, label: "选区移出消息区", release: selectOutsideMessages },
]);
const NO_SELECTION_CASES = POINTERS.flatMap((pointer) => [
  { pointer, label: "无选区", prepare: clearSelection },
  { pointer, label: "选区折叠成光标", prepare: collapseInReply },
  { pointer, label: "选区在消息区外", prepare: selectOutsideMessages },
]);

const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  cleanup();
  vi.useRealTimers();
  if (originalMatchMedia !== undefined) Object.defineProperty(window, "matchMedia", originalMatchMedia);
});

it.each(TRIGGER_CASES)("#870 标准1 贴底且选中加粗中文时，$label 不改 scrollTop 并出「有新消息」胶囊（$pointer）", ({ pointer, key, startStatus }) => {
  mockPointer(pointer);
  const view = mount(startStatus);
  selectInReply(pointer, BOLD_PICK);
  expect(view.scroller.scrollTop).toBe(AT_BOTTOM_SCROLL_TOP_PX);
  view.run(key);
  expect(document.getSelection()?.toString()).toContain(BOLD_PICK.expected);
  expect(view.scroller.scrollTop).toBe(AT_BOTTOM_SCROLL_TOP_PX);
  expect(queryPill()).not.toBeNull();
});

it.each(PICK_CASES)("#870 标准1 选区为$label 时 AI 追加和流式更新都不改 scrollTop 并出胶囊（$pointer）", ({ pointer, pick }) => {
  mockPointer(pointer);
  const view = mount("working");
  selectInReply(pointer, pick);
  expect(document.getSelection()?.toString()).toBe(pick.expected);
  view.run("append");
  view.run("stream");
  expect(view.scroller.scrollTop).toBe(AT_BOTTOM_SCROLL_TOP_PX);
  expect(queryPill()).not.toBeNull();
  expect(document.getSelection()?.toString()).toBe(pick.expected);
});

it.each(POINTERS)("#870 标准1 例外：选字期间用户主动发送（强制滚底）照旧贴底并收起胶囊（%s）", (pointer) => {
  mockPointer(pointer);
  const view = mount("working");
  selectInReply(pointer, BOLD_PICK);
  view.run("append");
  expect(queryPill()).not.toBeNull();
  view.forceScrollBottom();
  expect(view.scroller.scrollTop).toBe(view.bottomTop());
  expect(queryPill()).toBeNull();
});

it.each(POINTERS)("#870 标准2 暂停跟随后点「有新消息」胶囊滚到最底并收起胶囊（%s）", (pointer) => {
  mockPointer(pointer);
  const view = mount("working");
  selectInReply(pointer, BOLD_PICK);
  view.run("append");
  view.run("stream");
  expect(view.scroller.scrollTop).toBe(AT_BOTTOM_SCROLL_TOP_PX);
  tapPill(pointer);
  view.settle();
  expect(view.scroller.scrollTop).toBe(view.bottomTop());
  expect(view.scroller.scrollTop).toBeGreaterThan(AT_BOTTOM_SCROLL_TOP_PX);
  expect(queryPill()).toBeNull();
});

it.each(RELEASE_CASES)("#870 标准3 暂停跟随后$label 且仍在底部附近时自动滚到最底并收起胶囊（$pointer）", ({ pointer, release }) => {
  mockPointer(pointer);
  const view = mount("working");
  selectInReply(pointer, BOLD_PICK);
  view.run("append");
  expect(view.scroller.scrollTop).toBe(AT_BOTTOM_SCROLL_TOP_PX);
  expect(queryPill()).not.toBeNull();
  selectionChanged(release);
  view.settle();
  expect(view.scroller.scrollTop).toBe(view.bottomTop());
  expect(view.scroller.scrollTop).toBeGreaterThan(AT_BOTTOM_SCROLL_TOP_PX);
  expect(queryPill()).toBeNull();
});

it.each(POINTERS)("#870 标准3 暂停期间手动往上滚离底部后取消选区，不拉回底部且胶囊保留（%s）", (pointer) => {
  mockPointer(pointer);
  const view = mount("working");
  selectInReply(pointer, BOLD_PICK);
  view.run("append");
  expect(queryPill()).not.toBeNull();
  view.userScrollTo(USER_SCROLLED_UP_TOP_PX);
  view.run("stream");
  selectionChanged(clearSelection);
  view.settle();
  expect(view.scroller.scrollTop).toBe(USER_SCROLLED_UP_TOP_PX);
  expect(queryPill()).not.toBeNull();
});

it.each(NO_SELECTION_CASES)("#870 标准4 $label 时 isWorking 变化、追加、流式更新照旧贴底且不出胶囊（$pointer）", ({ pointer, prepare }) => {
  mockPointer(pointer);
  const view = mount("idle");
  selectionChanged(prepare);
  const offsetsFromBottom: number[] = [];
  for (const trigger of ["working", "append", "stream"] as const) {
    view.run(trigger);
    offsetsFromBottom.push(view.bottomTop() - view.scroller.scrollTop);
  }
  expect(offsetsFromBottom).toEqual([0, 0, 0]);
  expect(view.bottomTop()).toBe(AT_BOTTOM_SCROLL_TOP_PX + 3 * GROWTH_PX);
  expect(queryPill()).toBeNull();
});

// 性质（标准 2）：选区暂停期间来了新内容，只要取消选区前位置已被往上挪超 64px（即使 scroll 事件尚未到达），
// 无论期间新内容长高多少、挪走了多少、以何种方式取消选区，都不得拽回底部，「有新消息」必须保留。
const UNREPORTED_SCROLL_UP_CASES = POINTERS.flatMap((pointer) => [
  { pointer, label: "新增 1 段且刚超 64px 阈值", growSteps: 1, movedUpPx: 65 },
  { pointer, label: "新增 1 段且往上挪 120px", growSteps: 1, movedUpPx: 120 },
  { pointer, label: "新增 2 段且往上挪 80px", growSteps: 2, movedUpPx: 80 },
  { pointer, label: "新增 3 段且往上挪 160px", growSteps: 3, movedUpPx: 160 },
]);

const UNREPORTED_RELEASE_CASES = POINTERS.flatMap((pointer) => [
  { pointer, label: "选区清空", release: clearSelection },
  { pointer, label: "选区折叠成光标", release: collapseInReply },
  { pointer, label: "选区移出消息区", release: selectOutsideMessages },
]);

it.each(UNREPORTED_SCROLL_UP_CASES)(
  "标准2 性质：选区暂停推新内容后未报 scroll 往上挪超 64px，取消选区不拽回底部且保留「有新消息」（$label，$pointer）",
  ({ pointer, growSteps, movedUpPx }) => {
    mockPointer(pointer);
    const view = mount("working");
    selectInReply(pointer, BOLD_PICK);
    for (let i = 0; i < growSteps; i += 1) {
      view.run("append");
    }
    expect(queryPill()).not.toBeNull();
    const targetTop = AT_BOTTOM_SCROLL_TOP_PX - movedUpPx;
    // Set scrollTop without calling settle(), so no scroll event is dispatched before selectionchange.
    view.scroller.scrollTop = targetTop;
    selectionChanged(clearSelection);
    view.settle();
    expect(view.scroller.scrollTop).toBe(targetTop);
    expect(queryPill()).not.toBeNull();
  },
);

it.each(UNREPORTED_RELEASE_CASES)(
  "标准2 例子：选区暂停推新内容后 scrollTop 调小到 40（无 scroll）并$label，位置不动且「有新消息」还在（$pointer）",
  ({ pointer, release }) => {
    mockPointer(pointer);
    const view = mount("working");
    selectInReply(pointer, BOLD_PICK);
    view.run("append");
    expect(queryPill()).not.toBeNull();
    view.scroller.scrollTop = USER_SCROLLED_UP_TOP_PX;
    selectionChanged(release);
    view.settle();
    expect(view.scroller.scrollTop).toBe(USER_SCROLLED_UP_TOP_PX);
    expect(queryPill()).not.toBeNull();
  },
);

// 标准2：往上挪是累计的。前一段已经报过 scroll、最后一段还没报时取消选中，同样不得拽回。
const SPLIT_SCROLL_UP_CASES = POINTERS.flatMap((pointer) => [
  { pointer, reportedPx: 40, unreportedPx: 40 },
  { pointer, reportedPx: 60, unreportedPx: 5 },
]);

it.each(SPLIT_SCROLL_UP_CASES)(
  "标准2 选区暂停时往上挪 $reportedPx px 已报 scroll、再挪 $unreportedPx px 未报，取消选区不拽回底部且保留「有新消息」（$pointer）",
  ({ pointer, reportedPx, unreportedPx }) => {
    mockPointer(pointer);
    const view = mount("working");
    selectInReply(pointer, BOLD_PICK);
    view.run("append");
    view.run("append");
    view.userScrollTo(AT_BOTTOM_SCROLL_TOP_PX - reportedPx);
    const targetTop = AT_BOTTOM_SCROLL_TOP_PX - reportedPx - unreportedPx;
    view.scroller.scrollTop = targetTop;
    selectionChanged(clearSelection);
    view.settle();
    expect(view.scroller.scrollTop).toBe(targetTop);
    expect(queryPill()).not.toBeNull();
  },
);

it("标准3 选区暂停期间可视区长高把 scrollTop 压低超 64px、之后又来新内容（人没翻过），取消选区仍跟到底且收起「有新消息」", () => {
  mockPointer("coarse");
  const view = mount("working");
  selectInReply("coarse", BOLD_PICK);
  view.run("append");
  // 可视区 400 → 600：浏览器只把位置压到新底边（200 → 48），scroll 事件等下一段内容渲染后才发。
  view.resizeViewport(600);
  expect(view.scroller.scrollTop).toBe(view.bottomTop());
  view.run("append");
  view.run("append");
  expect(view.bottomTop() - view.scroller.scrollTop).toBeGreaterThan(64);
  selectionChanged(clearSelection);
  view.settle();
  expect(view.scroller.scrollTop).toBe(view.bottomTop());
  expect(queryPill()).toBeNull();
});

it("选区暂停累计上翻超 64px 后取消选区，即使未报 scroll 紧接着来新内容也不拽回", () => {
  mockPointer("coarse");
  const view = mount("working");
  selectInReply("coarse", BOLD_PICK);
  view.run("append");
  view.run("append");
  view.userScrollTo(AT_BOTTOM_SCROLL_TOP_PX - 40);
  const targetTop = AT_BOTTOM_SCROLL_TOP_PX - 80;
  view.scroller.scrollTop = targetTop;
  selectionChanged(clearSelection);
  // 紧接着直接追加内容（在 scroll 事件到达之前触发）
  view.run("append");
  expect(view.scroller.scrollTop).toBe(targetTop);
  expect(queryPill()).not.toBeNull();
});

// 标准2：可视区长高（键盘收起、输入框变矮）最多把位置压到新底边。暂停后新内容已经长在下面时一格也压不动，
// 这之后位置变小全是人划的，超过 64 像素就不得拽回。
const KEYBOARD_UP_CLIENT_HEIGHT_PX = 300;
const KEYBOARD_GONE_CLIENT_HEIGHT_PX = 400;
const SCROLL_UP_AFTER_RESIZE_CASES = POINTERS.flatMap((pointer) =>
  [true, false].flatMap((reported) =>
    [65, 100, 140].map((movedUpPx) => ({ pointer, reported, movedUpPx, label: reported ? "已报 scroll" : "未报 scroll" })),
  ),
);

it.each(SCROLL_UP_AFTER_RESIZE_CASES)(
  "标准2 选区暂停推新内容后可视区长高、再往上划 $movedUpPx px（$label），取消选区不拽回且保留「有新消息」（$pointer）",
  ({ pointer, reported, movedUpPx }) => {
    mockPointer(pointer);
    const view = mount("working");
    view.resizeViewport(KEYBOARD_UP_CLIENT_HEIGHT_PX);
    const bottomBefore = view.bottomTop();
    view.userScrollTo(bottomBefore);
    selectInReply(pointer, BOLD_PICK);
    view.run("append");
    view.run("append");
    view.run("append");
    view.resizeViewport(KEYBOARD_GONE_CLIENT_HEIGHT_PX);
    view.settle();
    // 前提：下面已经长出 144 px，可视区长高 100 px 压不动位置。
    expect(view.scroller.scrollTop).toBe(bottomBefore);
    const targetTop = bottomBefore - movedUpPx;
    if (reported) view.userScrollTo(targetTop);
    else view.scroller.scrollTop = targetTop;
    selectionChanged(clearSelection);
    view.settle();
    expect(view.scroller.scrollTop).toBe(targetTop);
    expect(queryPill()).not.toBeNull();
  },
);

it("标准3 选区暂停期间内容变矮把 scrollTop 压低超 64px、之后又来新内容（人没翻过），取消选区仍跟到底且收起「有新消息」", async () => {
  mockPointer("coarse");
  const view = mount("working");
  selectInReply("coarse", BOLD_PICK);
  view.run("append");
  view.run("append");
  view.shrinkContent(200);
  expect(AT_BOTTOM_SCROLL_TOP_PX - view.scroller.scrollTop).toBeGreaterThan(64);
  await Promise.resolve();
  view.run("append");
  view.run("append");
  expect(view.bottomTop() - view.scroller.scrollTop).toBeGreaterThan(64);
  selectionChanged(clearSelection);
  view.settle();
  expect(view.scroller.scrollTop).toBe(view.bottomTop());
  expect(queryPill()).toBeNull();
});

// 标准3：位置刚被压低、scroll 事件还没到，同一帧就来一长段回复（超过 64 px）。压下去的量不是人翻的。
const LONG_REPLY_PX = 200;
const CLAMP_BEFORE_LONG_REPLY_CASES = [
  { label: "可视区长高", clamp: (view: ConversationScrollView) => { view.resizeViewport(600); } },
  { label: "内容变矮", clamp: (view: ConversationScrollView) => { view.shrinkContent(200); } },
];

it.each(CLAMP_BEFORE_LONG_REPLY_CASES)(
  "标准3 选区暂停期间$label把 scrollTop 压低、同一帧来一长段新内容（人没翻过），取消选区仍跟到底且收起「有新消息」",
  async ({ clamp }) => {
    mockPointer("coarse");
    const view = mount("working");
    selectInReply("coarse", BOLD_PICK);
    view.run("append");
    clamp(view);
    expect(AT_BOTTOM_SCROLL_TOP_PX - view.scroller.scrollTop).toBeGreaterThan(64);
    await Promise.resolve();
    view.run("append", LONG_REPLY_PX);
    view.run("append");
    selectionChanged(clearSelection);
    view.settle();
    expect(view.scroller.scrollTop).toBe(view.bottomTop());
    expect(queryPill()).toBeNull();
  },
);
