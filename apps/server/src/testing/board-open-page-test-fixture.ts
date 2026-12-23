// 「打开某页」只写在这一处（真浏览器测试）：打开设备、工单、CI、额度，切换界面语言，回对话列表。
// 底栏换排法时只改这份。组件测试用的是 apps/board/src/testing/board-shell/open-board-page-test-fixture.ts。
// 手机上底栏只在满屏列表和抽屉里：别的页先拉出抽屉再点，抽屉已经开着就直接用。
import type { Locator, Page } from "playwright-core";

export type BoardPage = "devices" | "issues" | "ci" | "quota";
/** 电脑用鼠标点，手机要用手指点的传 `tapEntry`。 */
export type PressLocator = (target: Locator, options?: { readonly timeout?: number }) => Promise<void>;

const PAGES: Readonly<Record<BoardPage, { readonly entry: string; readonly view: string }>> = {
  devices: { entry: "devices-open-button", view: "devices-view" },
  issues: { entry: "issues-open-button", view: "sidebar-issues-page" },
  ci: { entry: "ci-open-button", view: "sidebar-ci-page" },
  quota: { entry: "quota-open-button", view: "quota-page" },
};
const PAGE_NAMES = ["devices", "issues", "ci", "quota"] as const;
const LOCALE_ENTRY = "locale-toggle";
const DRAWER_CLOSED_MS = 5_000;

/** 等待上限（毫秒）。`null` 是不写上限，跟着这个浏览器窗口的默认值走。 */
type WaitLimit = number | null;

export interface EntryOptions {
  readonly press?: PressLocator;
  /** 第一步：等入口或三条杠出来。 */
  readonly entryMs?: WaitLimit;
  /** 第二步：抽屉拉开以后等里面的入口，不写就跟第一步一样。 */
  readonly drawerEntryMs?: WaitLimit;
  /** 点三条杠那一下的上限，默认不写。 */
  readonly triggerPressMs?: WaitLimit;
}

export interface PageOptions extends EntryOptions {
  /** 点了以后等这一页显示（或收起）。 */
  readonly pageMs?: WaitLimit;
}

const clickEntry: PressLocator = (target, options) => target.click(options);
export const tapEntry: PressLocator = (target, options) => target.tap(options);

function shown(page: Page, testId: string): Locator {
  return page.getByTestId(testId).filter({ visible: true }).first();
}

function drawerOf(page: Page): Locator {
  return shown(page, "mobile-drawer-content");
}

async function waitUntil(target: Locator, state: "visible" | "hidden", limit: WaitLimit): Promise<void> {
  await target.waitFor(limit === null ? { state } : { state, timeout: limit });
}

async function pressEntry(page: Page, entryId: string, options: EntryOptions, limit: WaitLimit): Promise<void> {
  const { press = clickEntry, drawerEntryMs = limit, triggerPressMs = null } = options;
  // 不取 first()：冒出两个看得见的同名入口时，等和点都会当场报错。
  const entry = page.getByTestId(entryId).filter({ visible: true });
  const trigger = shown(page, "mobile-drawer-trigger");
  await waitUntil(entry.or(trigger).first(), "visible", limit);
  if ((await entry.count()) === 0 && (await drawerOf(page).count()) === 0) {
    await (triggerPressMs === null ? press(trigger) : press(trigger, { timeout: triggerPressMs }));
  }
  await waitUntil(entry, "visible", drawerEntryMs);
  await press(entry);
}

/** 打开一页，等它显示、抽屉收起。 */
export async function openBoardPage(page: Page, target: BoardPage, options: PageOptions = {}): Promise<void> {
  const { entryMs = 5_000, pageMs = 5_000 } = options;
  const view = shown(page, PAGES[target].view);
  if ((await view.count()) > 0) throw new Error(`page "${target}" is already open: pressing its entry would close it`);
  await pressEntry(page, PAGES[target].entry, options, entryMs);
  await waitUntil(view, "visible", pageMs);
  await waitUntil(drawerOf(page), "hidden", DRAWER_CLOSED_MS);
}

async function openPageName(page: Page): Promise<BoardPage> {
  for (const name of PAGE_NAMES) {
    if ((await shown(page, PAGES[name].view).count()) > 0) return name;
  }
  throw new Error("no page is open");
}

/** 收起正开着的那一页，回到对话列表（手机）或原来的主区（电脑）。眼下的做法是再点一次它的入口。 */
export async function backToBoardList(page: Page, options: PageOptions = {}): Promise<void> {
  const { entryMs = 5_000, pageMs = 5_000 } = options;
  const { entry, view } = PAGES[await openPageName(page)];
  await pressEntry(page, entry, options, entryMs);
  await waitUntil(shown(page, view), "hidden", pageMs);
  await waitUntil(drawerOf(page), "hidden", DRAWER_CLOSED_MS);
}

/** 切换界面语言。抽屉开着的话，切完照旧开着。 */
export async function switchBoardLocale(page: Page, options: EntryOptions = {}): Promise<void> {
  await pressEntry(page, LOCALE_ENTRY, options, options.entryMs ?? null);
}
