// @vitest-environment happy-dom
import type { Locale } from "@orca-board/i18n";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { PointerEventsCheckLevel, userEvent, type UserEvent } from "@testing-library/user-event";
import { useState, type FunctionComponent, type ReactElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { BoardListDrawer } from "./BoardListDrawer.tsx";
import { SidebarBottomEntries } from "./SidebarBottomEntries.tsx";

// 「更多」里有什么、怎么收起、键盘怎么走（标准 4、5、7）。接口约定写在 SidebarBottomEntries.layout.test.tsx 开头。
// 从底栏的「更多」点开来测。从底下升起还是往上弹、压暗、盖住底栏、每行多高，要真排版才看得出，在 apps/server/src/testing/board-bottom-bar.e2e.test.ts。

const ROWS = {
  "zh-CN": { more: "更多", pages: ["CI", "额度", "设备"], roles: "编排", language: "切换界面语言", short: "中/EN" },
  en: { more: "More", pages: ["CI", "Quota", "Devices"], roles: "Roles", language: "Switch display language", short: "EN/ZH" },
} as const satisfies Record<Locale, unknown>;

const LAYOUTS = ["phone", "desktop"] as const;
const PAGE_IDS = ["ci-open-button", "quota-open-button", "devices-open-button", "roles-open-button"] as const;

afterEach(cleanup);

type LooseComponent = FunctionComponent<Readonly<Record<string, unknown>>>;
function isComponent(value: unknown): value is LooseComponent {
  return typeof value === "function";
}
/** 约定里的新属性还没写进组件：先什么属性都收，功能没写时测试是红的，但过得了类型检查。 */
function loose(value: unknown): LooseComponent {
  if (!isComponent(value)) throw new Error("不是组件");
  return value;
}
const BottomEntries = loose(SidebarBottomEntries);
const ListDrawer = loose(BoardListDrawer);

function renderMenu(props: Readonly<Record<string, unknown>> = {}) {
  const calls: string[] = [];
  const log = (name: string) => (): void => { calls.push(name); };
  const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
  render(
    <>
      <BottomEntries
        locale="zh-CN" layout="phone" activeEntry={null} onOpenConversations={log("conversations")} onOpenIssues={log("issues")}
        onOpenCi={log("ci-open-button")} onOpenQuota={log("quota-open-button")} onOpenDevices={log("devices-open-button")}
        onOpenRoles={log("roles-open-button")} onToggleLocale={log("locale-toggle")} {...props}
      />
      <p data-testid="elsewhere">elsewhere</p>
    </>,
  );
  return { user, calls, trigger: screen.getByTestId("more-open-button") };
}

async function openMenu(user: UserEvent): Promise<HTMLElement> {
  await user.click(screen.getByTestId("more-open-button"));
  return screen.findByTestId("more-menu-popup");
}

async function expectClosed(when: string): Promise<HTMLElement> {
  await waitFor(() => { expect(screen.queryByTestId("more-menu-popup"), `${when}：收起`).toBeNull(); });
  const trigger = screen.getByTestId("more-open-button");
  expect(trigger.getAttribute("aria-expanded"), `${when}：按钮报告已收起`).toBe("false");
  return trigger;
}

async function expectClosedWithFocusOnMore(when: string): Promise<void> {
  const trigger = await expectClosed(when);
  await waitFor(() => { expect(document.activeElement, `${when}：焦点回到「更多」`).toBe(trigger); });
}

function rowTexts(popup: HTMLElement): readonly string[] {
  return Array.from(popup.querySelectorAll('[role="menuitem"], [role="separator"]'))
    .map((el) => (el.getAttribute("role") === "separator" ? "---" : el.textContent.replace(/\s+/gu, " ").trim()));
}

function textBeforeFirstRow(popup: HTMLElement): string {
  const [first] = within(popup).getAllByRole("menuitem");
  if (first === undefined) throw new Error("「更多」里一项都没有");
  const range = document.createRange();
  range.setStart(popup, 0);
  range.setEndBefore(first);
  return range.toString().trim();
}

it.each(LAYOUTS.flatMap((layout) => (["zh-CN", "en"] as const).map((locale) => [layout, locale] as const)))(
  "标准 4、7（%s，%s）：依次是 CI、额度、设备，隔一条线是切换语言；编排接上以后排在设备后面、线的前面",
  async (layout, locale) => {
    const words = ROWS[locale];
    const languageRow: unknown = expect.stringMatching(new RegExp(`^${words.language} ?${words.short}$`, "u"));
    const first = renderMenu({ layout, locale, onOpenRoles: undefined });
    expect(first.trigger.textContent.trim()).toBe(words.more);
    expect(first.trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(first.trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("more-menu-popup")).toBeNull();

    const popup = await openMenu(first.user);
    const title = layout === "phone" ? words.more : "";
    expect(textBeforeFirstRow(popup), "手机顶上有标题，电脑没有").toBe(title);
    expect(screen.queryAllByTestId("more-menu-backdrop"), "只有手机后面压暗").toHaveLength(layout === "phone" ? 1 : 0);
    expect(first.trigger.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("menu", { name: words.more })).toBe(popup);
    expect(rowTexts(popup)).toEqual([...words.pages, "---", languageRow]);
    expect(within(popup).queryByTestId("roles-open-button")).toBeNull();
    cleanup();

    const wired = renderMenu({ layout, locale });
    expect(rowTexts(await openMenu(wired.user))).toEqual([...words.pages, words.roles, "---", languageRow]);
  },
);

it.each(LAYOUTS)("标准 4（%s）：点外面、按 Esc 都会收起，什么动作都不走；按 Esc 后焦点回到「更多」（点外面的焦点在真浏览器里测）", async (layout) => {
  const { user, calls } = renderMenu({ layout });
  await openMenu(user);
  await user.keyboard("{Escape}");
  await expectClosedWithFocusOnMore("按 Esc");

  await openMenu(user);
  await user.pointer({ keys: "[MouseLeft]", target: screen.getByTestId("elsewhere") });
  await expectClosed("点外面");
  expect(calls).toEqual([]);
});

it.each(LAYOUTS)("标准 4、5、7（%s）：选任何一项（切换语言也算）都会收起，焦点回到「更多」，只走那一项的动作", async (layout) => {
  const { user, calls } = renderMenu({ layout });
  const picked: string[] = [];
  for (const id of [...PAGE_IDS, "locale-toggle"]) {
    const popup = await openMenu(user);
    await user.click(within(popup).getByTestId(id));
    picked.push(id);
    await expectClosedWithFocusOnMore(`选 ${id}`);
    expect(calls).toEqual(picked);
  }
});

it.each(LAYOUTS)("标准 4（%s）：只用键盘，从「更多」打开，方向键依次走到每一项，回车选中", async (layout) => {
  const { user, calls, trigger } = renderMenu({ layout });
  // 手机上「更多」是第三个按钮，电脑上是第二个。
  for (let stop = 0; stop < (layout === "phone" ? 3 : 2); stop += 1) await user.tab();
  expect(document.activeElement, "Tab 走得到「更多」").toBe(trigger);
  await user.keyboard("{Enter}");
  const popup = await screen.findByTestId("more-menu-popup");
  await waitFor(() => { expect(popup.contains(document.activeElement), "焦点进到弹层里").toBe(true); });

  const focused = (): string | undefined => (document.activeElement instanceof HTMLElement ? document.activeElement.dataset["testid"] : undefined);
  await user.keyboard("{Home}");
  const visited = [focused()];
  for (let step = 0; step < 4; step += 1) {
    await user.keyboard("{ArrowDown}");
    visited.push(focused());
  }
  expect(visited).toEqual([...PAGE_IDS, "locale-toggle"]);

  await user.keyboard("{Home}{ArrowDown}{Enter}");
  await expectClosedWithFocusOnMore("回车选中");
  expect(calls).toEqual(["quota-open-button"]);
});

it("标准 3、7：正在看里面任何一页时「更多」亮着，看别的页时不亮", () => {
  const pressed = (["ci", "quota", "devices", "roles", "issues", "overview", "conversations", null] as const).map((activeEntry) => {
    const { trigger } = renderMenu({ activeEntry });
    const state = trigger.getAttribute("aria-pressed");
    cleanup();
    return state;
  });
  expect(pressed).toEqual(["true", "true", "true", "true", "false", "false", "false", "false"]);
});

function DrawerHarness(props: { readonly onOpenCi: () => void }): ReactElement {
  const [open, setOpen] = useState<boolean>(true);
  const noop = (): void => undefined;
  return (
    <ListDrawer
      open={open} onOpenChange={setOpen} locale="zh-CN" waitingAgentCount={0} isDisconnected={false} activeEntry="conversations"
      onOpenConversations={noop} onOpenOverview={noop} onOpenIssues={noop} onOpenCi={props.onOpenCi} onOpenQuota={noop}
      onOpenDevices={noop} onOpenRoles={noop} onToggleLocale={noop}
    >
      <p>list</p>
    </ListDrawer>
  );
}

it("标准 1、4、7：抽屉底下是同一条底栏；在里面点开「更多」，按一次 Esc 只收起「更多」，再按一次才关抽屉", async () => {
  const user = userEvent.setup();
  const onOpenCi = vi.fn();
  render(<DrawerHarness onOpenCi={onOpenCi} />);
  const drawer = await screen.findByTestId("mobile-drawer-content");
  const bar = within(drawer).getByTestId("sidebar-bottom-entries");
  expect(within(bar).getAllByRole("button").map((el) => el.textContent.trim())).toEqual(["对话", "总览", "工单", "更多"]);

  await openMenu(user);
  expect(screen.getByTestId("roles-open-button").textContent.trim()).toBe("编排");
  await user.keyboard("{Escape}");
  await expectClosedWithFocusOnMore("抽屉里按 Esc");
  expect(screen.queryByTestId("mobile-drawer-content"), "抽屉还开着").not.toBeNull();

  await user.click(within(await openMenu(user)).getByTestId("ci-open-button"));
  expect(onOpenCi).toHaveBeenCalledTimes(1);
  await waitFor(() => { expect(screen.queryByTestId("more-menu-popup")).toBeNull(); });

  await user.keyboard("{Escape}");
  await waitFor(() => { expect(screen.queryByTestId("mobile-drawer-content"), "再按 Esc 关抽屉").toBeNull(); });
});
