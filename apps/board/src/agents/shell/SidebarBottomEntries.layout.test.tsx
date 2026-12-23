// @vitest-environment happy-dom
import type { Locale } from "@orca-board/i18n";
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { FunctionComponent } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { SidebarBottomEntries } from "./SidebarBottomEntries.tsx";

// 底栏重新排（甲）的接口约定。这几份测试都照它写，实现照它做：
//
// 一、SidebarBottomEntries：手机、电脑、抽屉里共用的那一条
//   layout: "phone" | "desktop"   必填，由外面传。phone 是「对话、总览、工单、更多」，图标在上字在下；desktop 是「总览、工单、更多」，图标在字左边。
//                                 按看板现有的宽窄屏判断传（isWideViewport），不按用在哪个外壳传：宽屏上设备页还没拿到快照时用的也是 NarrowListChrome。
//   activeEntry: BottomNavEntry | null，BottomNavEntry = "conversations" | "overview" | "issues" | "ci" | "quota" | "devices" | "roles"
//                                 手机上对话列表、对话页和普通终端页拉出来的抽屉传 "conversations"；工单详情传 "issues"；出错记录传 null（底栏没有它的按钮，都不亮）。
//   onOpenConversations / onOpenIssues / onOpenCi / onOpenQuota / onOpenDevices / onToggleLocale: 必填
//   onOpenOverview? / onOpenRoles?: 可不传。不传就完全不出现；传了就出现在定好的位置。#1349、#1346 只传这两个。
//   locale、className?: 照旧
// 二、SidebarMoreMenu（新文件 SidebarMoreMenu.tsx）：「更多」按钮加它弹出来的那一层
//   locale、layout、activeEntry、onOpenCi、onOpenQuota、onOpenDevices、onOpenRoles?、onToggleLocale，意思同上。
//   用仓库里现成的 @base-ui/react/menu（ConversationMenu 就是它），手机、电脑同一个组件，只是位置和样子不同，不用 Drawer、Dialog：
//   role 是 menu / menuitem / separator，按钮带 aria-haspopup="menu" 和 aria-expanded，点外面、Esc、方向键、焦点回到按钮都由它管。
// 三、BoardListDrawer 和 SidebarChromeNavHandlers 同样加上必填的 onOpenConversations、可不传的 onOpenOverview / onOpenRoles，原样往下传。
// 四、data-testid（设备、工单、CI、额度、语言沿用原来的名字，搬进「更多」以后也叫这个）
//   整条 sidebar-bottom-entries；按钮 conversations-open-button、overview-open-button、issues-open-button、more-open-button；
//   弹层 more-menu-popup；里面 ci-open-button、quota-open-button、devices-open-button、roles-open-button、locale-toggle。
// 五、亮着 = 那个按钮 aria-pressed="true"，别的按钮都是 "false"，「更多」也一样；颜色跟着变。
// 六、手机上除对话页（含它的子页）和普通终端页，每页看得见的底栏正好一条，在页面里、不在抽屉里；藏着的页（hidden）里的不算。
//   没有底栏的页连节点都不留。键盘弹没弹起用 visual-viewport-store.ts，弹起时整条收起。
// 七、手机上点「对话」：关掉正在看的页，也关掉正在看的对话，回到满屏的对话列表。点已经亮着的工单、CI、额度、设备：留在那一页，工单详情里点「工单」回工单列表。
//     电脑上再点一次就关掉那一页的老行为不变。
// 八、「更多」收起后焦点回到「更多」：选了一页、换过去以后，焦点在新那一页的「更多」上，所以换页时别把底栏拆了重建。抽屉里点开「更多」，按一次 Esc 只收起「更多」，抽屉还在。
// 九、手机上「更多」那一层：最顶上是标题「更多」（看得见的字，在第一项上面）；贴着屏幕底边、跟屏幕一样宽，盖住底栏；后面整屏压暗，压暗的那层
//     data-testid 是 more-menu-backdrop。从抽屉里点开也一样：整屏宽，不缩在抽屉里，抽屉也被压暗。电脑上没有标题、没有压暗的那层，从按钮往上弹。
// 十、在抽屉里点「对话、总览、工单」，或在抽屉的「更多」里选了一页：抽屉也收起。从「更多」选的，焦点到新那一页的「更多」上。切换语言不是换页，抽屉留着，跟现在一样。
// 十一、字：「更多 / More」是新词条。「总览 / Work」「编排 / Roles」词典里现在也没有，跟着这两个留好的位置一起加，#1349、#1346 就只用传打开动作。
//     其余用现成的：board.conversations_title、board.issues_entry、board.ci_entry、board.quota_entry、board.devices_entry、board.locale_toggle_aria（左边写出来）、board.locale_toggle_short（右边）。

type BottomNavEntry = "conversations" | "overview" | "issues" | "ci" | "quota" | "devices" | "roles";
interface BarProps {
  readonly layout: "phone" | "desktop";
  readonly locale?: Locale;
  readonly activeEntry?: BottomNavEntry | null;
  readonly onOpenOverview?: () => void;
  readonly onOpenRoles?: () => void;
}

/** 新属性还没写进组件，这里照约定的类型挂：功能没写时测试是红的，但过得了类型检查。 */
function isBar(value: unknown): value is FunctionComponent<BarProps> {
  return typeof value === "function";
}

const LABELS = {
  "zh-CN": { conversations: "对话", overview: "总览", issues: "工单", more: "更多", nav: "看板底部入口" },
  en: { conversations: "Conversations", overview: "Work", issues: "Issues", more: "More", nav: "Board navigation" },
} as const satisfies Record<Locale, Record<string, string>>;

afterEach(cleanup);

function makeHandlers() {
  return {
    onOpenConversations: vi.fn(), onOpenIssues: vi.fn(), onOpenCi: vi.fn(),
    onOpenQuota: vi.fn(), onOpenDevices: vi.fn(), onToggleLocale: vi.fn(),
  };
}

function renderBar(props: BarProps) {
  const handlers = makeHandlers();
  const Bar: unknown = SidebarBottomEntries;
  if (!isBar(Bar)) throw new Error("SidebarBottomEntries 不是组件");
  render(<Bar locale="zh-CN" activeEntry={null} {...handlers} {...props} />);
  return { handlers, bar: screen.getByTestId("sidebar-bottom-entries") };
}

const buttonsIn = (bar: HTMLElement): readonly HTMLElement[] => within(bar).getAllByRole("button");
const textsIn = (bar: HTMLElement): readonly string[] => buttonsIn(bar).map((el) => el.textContent.trim());
const litIn = (bar: HTMLElement): readonly string[] => buttonsIn(bar)
  .filter((el) => el.getAttribute("aria-pressed") === "true").map((el) => el.dataset["testid"] ?? "");

it.each(["zh-CN", "en"] as const)("标准 1、7 手机（%s）：总览没接上时是「对话、工单、更多」，接上后总览排在对话和工单中间；每个按钮都有图标和字", (locale) => {
  const words = LABELS[locale];
  const { bar } = renderBar({ layout: "phone", locale });
  expect(textsIn(bar)).toEqual([words.conversations, words.issues, words.more]);
  expect(bar.getAttribute("aria-label")).toBe(words.nav);
  expect(within(bar).queryByTestId("overview-open-button")).toBeNull();
  cleanup();

  const wired = renderBar({ layout: "phone", locale, onOpenOverview: vi.fn() });
  expect(textsIn(wired.bar)).toEqual([words.conversations, words.overview, words.issues, words.more]);
  expect(buttonsIn(wired.bar).map((el) => el.dataset["testid"])).toEqual([
    "conversations-open-button", "overview-open-button", "issues-open-button", "more-open-button",
  ]);
  expect(buttonsIn(wired.bar).map((el) => el.querySelectorAll("svg").length)).toEqual([1, 1, 1, 1]);
});

it.each(["zh-CN", "en"] as const)("标准 1、7 电脑（%s）：总览没接上时是「工单、更多」，接上后是「总览、工单、更多」，没有「对话」", (locale) => {
  const words = LABELS[locale];
  expect(textsIn(renderBar({ layout: "desktop", locale }).bar)).toEqual([words.issues, words.more]);
  cleanup();

  const wired = renderBar({ layout: "desktop", locale, onOpenOverview: vi.fn() });
  expect(textsIn(wired.bar)).toEqual([words.overview, words.issues, words.more]);
  expect(buttonsIn(wired.bar).map((el) => el.querySelectorAll("svg").length)).toEqual([1, 1, 1]);
});

const LIT_CASES: readonly (readonly [BottomNavEntry | null, readonly string[], readonly string[]])[] = [
  ["conversations", ["conversations-open-button"], []],
  ["overview", ["overview-open-button"], ["overview-open-button"]],
  ["issues", ["issues-open-button"], ["issues-open-button"]],
  ["ci", ["more-open-button"], ["more-open-button"]],
  ["quota", ["more-open-button"], ["more-open-button"]],
  ["devices", ["more-open-button"], ["more-open-button"]],
  ["roles", ["more-open-button"], ["more-open-button"]],
  [null, [], []],
];

it.each(LIT_CASES)("标准 3、7：正在看 %s 时只亮对应的那一个，「更多」里的页亮「更多」", (activeEntry, onPhone, onDesktop) => {
  const wired = { activeEntry, onOpenOverview: vi.fn(), onOpenRoles: vi.fn() };
  expect(litIn(renderBar({ layout: "phone", ...wired }).bar)).toEqual(onPhone);
  cleanup();
  const { bar } = renderBar({ layout: "desktop", ...wired });
  expect(litIn(bar)).toEqual(onDesktop);
  expect(buttonsIn(bar).every((el) => ["true", "false"].includes(el.getAttribute("aria-pressed") ?? ""))).toBe(true);
});

it("标准 3、7：点对话、总览、工单各走各的动作，一次只走一个", async () => {
  const user = userEvent.setup();
  const onOpenOverview = vi.fn();
  const { handlers } = renderBar({ layout: "phone", onOpenOverview });
  const calls = (): readonly number[] =>
    [handlers.onOpenConversations, onOpenOverview, handlers.onOpenIssues].map((fn) => fn.mock.calls.length);

  await user.click(screen.getByTestId("conversations-open-button"));
  expect(calls()).toEqual([1, 0, 0]);
  await user.click(screen.getByTestId("overview-open-button"));
  expect(calls()).toEqual([1, 1, 0]);
  await user.click(screen.getByTestId("issues-open-button"));
  expect(calls()).toEqual([1, 1, 1]);
});

it("标准 1：CI、额度、设备、切换语言平时不在底栏上，点开「更多」才有", async () => {
  const user = userEvent.setup();
  renderBar({ layout: "phone" });
  const tucked = ["ci-open-button", "quota-open-button", "devices-open-button", "locale-toggle"];
  expect(tucked.map((id) => screen.queryByTestId(id))).toEqual([null, null, null, null]);

  await user.click(screen.getByTestId("more-open-button"));
  const popup = within(await screen.findByTestId("more-menu-popup"));
  expect(tucked.map((id) => popup.queryAllByTestId(id).length)).toEqual([1, 1, 1, 1]);
});
