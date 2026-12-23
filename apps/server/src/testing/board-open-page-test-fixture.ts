// 「打开某页」只写在这一处（真浏览器测试）：打开设备、工单、CI、额度，切换界面语言，回对话列表。
// 底栏换排法时只改这份。组件测试用的是 apps/board/src/testing/sidebar-tabs/open-board-page-test-fixture.ts。
// CI、额度、设备和切换语言收在「更多」里，先点开「更多」。
// 手机上对话页和普通终端页没有底栏：先拉出抽屉再点，抽屉已经开着就直接用。
import type { Locator, Page } from "playwright-core";

/** 电脑用鼠标点，手机要用手指点的传 `tapEntry`。 */
export type PressLocator = (target: Locator, options?: { readonly timeout?: number }) => Promise<void>;

const PAGES = {
  devices: { entry: "devices-open-button", view: "devices-view" },
  issues: { entry: "issues-open-button", view: "sidebar-issues-page" },
  ci: { entry: "ci-open-button", view: "sidebar-ci-page" },
  quota: { entry: "quota-open-button", view: "quota-page" },
} as const;
export type BoardPage = keyof typeof PAGES;
const PAGE_NAMES = ["devices", "issues", "ci", "quota"] as const;
const LOCALE_ENTRY = "locale-toggle";
const CONVERSATIONS_ENTRY = "conversations-open-button";
const MORE_ENTRY = "more-open-button";
const MORE_POPUP = "more-menu-popup";
/** 直接在底栏上的；别的都收在「更多」里。 */
const BAR_ENTRIES: ReadonlySet<string> = new Set([CONVERSATIONS_ENTRY, PAGES.issues.entry]);
const CLOSED_MS = 5_000;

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

/** 抽屉开着时底下那页的底栏也还看得见：这时只认抽屉里那条。 */
async function barButton(page: Page, testId: string): Promise<Locator> {
  const scope = (await drawerOf(page).count()) > 0 ? drawerOf(page) : page;
  // 不取 first()：冒出两个看得见的同名按钮时，等和点都会当场报错。
  return scope.getByTestId(testId).filter({ visible: true });
}

/** 走到一个入口并点它：对话页和普通终端页先用三条杠拉出抽屉；收在「更多」里的再点开「更多」。 */
async function pressEntry(page: Page, entryId: string, options: EntryOptions, limit: WaitLimit): Promise<void> {
  const { press = clickEntry, drawerEntryMs = limit, triggerPressMs = null } = options;
  const onBar = BAR_ENTRIES.has(entryId);
  const barEntryId = onBar ? entryId : MORE_ENTRY;
  const menuEntry = page.getByTestId(MORE_POPUP).getByTestId(entryId).filter({ visible: true });
  if (onBar || (await menuEntry.count()) === 0) {
    const trigger = shown(page, "mobile-drawer-trigger");
    await waitUntil(shown(page, barEntryId).or(trigger).first(), "visible", limit);
    if ((await shown(page, barEntryId).count()) === 0) {
      await (triggerPressMs === null ? press(trigger) : press(trigger, { timeout: triggerPressMs }));
      await waitUntil(shown(page, barEntryId), "visible", drawerEntryMs);
    }
    await press(await barButton(page, barEntryId));
    if (onBar) return;
  }
  await waitUntil(menuEntry, "visible", drawerEntryMs);
  await press(menuEntry);
  // 收完才算点完：正在消失的那层还看得见，下一步会点到它身上。
  await waitUntil(shown(page, MORE_POPUP), "hidden", CLOSED_MS);
}

/** 点开底栏上的「更多」，读里面从上到下每一行的字，再按 Esc 收起。抽屉开着就点抽屉里那条。 */
export async function readMoreMenu(page: Page, press: PressLocator = clickEntry): Promise<string[]> {
  await press(await barButton(page, MORE_ENTRY));
  const popup = shown(page, MORE_POPUP);
  await popup.waitFor({ state: "visible" });
  const texts = await popup.getByRole("menuitem").allInnerTexts();
  await page.keyboard.press("Escape");
  await popup.waitFor({ state: "hidden" });
  return texts.map((text) => text.replace(/\s+/gu, " ").trim());
}

/** 打开一页，等它显示、抽屉和「更多」收起。 */
export async function openBoardPage(page: Page, target: BoardPage, options: PageOptions = {}): Promise<void> {
  const { entryMs = 5_000, pageMs = 5_000 } = options;
  const view = shown(page, PAGES[target].view);
  if ((await view.count()) > 0) throw new Error(`page "${target}" is already open: pressing its entry could close it`);
  await pressEntry(page, PAGES[target].entry, options, entryMs);
  await waitUntil(view, "visible", pageMs);
  await waitUntil(drawerOf(page), "hidden", CLOSED_MS);
}

async function openPageName(page: Page): Promise<BoardPage> {
  for (const name of PAGE_NAMES) {
    if ((await shown(page, PAGES[name].view).count()) > 0) return name;
  }
  throw new Error("no page is open");
}

/** 收起正开着的那一页：手机上点「对话」回对话列表，电脑上再点一次它的入口、回到原来的主区。 */
export async function backToBoardList(page: Page, options: PageOptions = {}): Promise<void> {
  const { entryMs = 5_000, pageMs = 5_000 } = options;
  const { entry, view } = PAGES[await openPageName(page)];
  const onPhone = (await shown(page, CONVERSATIONS_ENTRY).count()) > 0;
  await pressEntry(page, onPhone ? CONVERSATIONS_ENTRY : entry, options, entryMs);
  await waitUntil(shown(page, view), "hidden", pageMs);
  await waitUntil(drawerOf(page), "hidden", CLOSED_MS);
}

/** 切换界面语言。抽屉开着的话，切完照旧开着。 */
export async function switchBoardLocale(page: Page, options: EntryOptions = {}): Promise<void> {
  await pressEntry(page, LOCALE_ENTRY, options, options.entryMs ?? null);
}
