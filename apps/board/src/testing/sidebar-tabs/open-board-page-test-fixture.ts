// 「打开某页」只写在这一处（组件测试）：打开设备、工单、CI、额度，切换界面语言，回对话列表。
// 底栏换排法时只改这份。真浏览器测试用的是 apps/server/src/testing/board-open-page-test-fixture.ts。
// CI、额度、设备和切换语言收在「更多」里，先点开「更多」。
// 手机上对话页和普通终端页没有底栏：先拉出抽屉再点，抽屉已经开着就直接用。
import { screen, waitFor, within } from "@testing-library/react";
import { expect } from "vitest";

export type BoardPage = "devices" | "issues" | "ci" | "quota";
/** 怎么点由测试定：鼠标点、手指点，或假时钟下的 fireEvent。 */
export type PressElement = (target: HTMLElement) => unknown;

const CONVERSATIONS_ENTRY = "conversations-open-button";
const ISSUES_ENTRY = "issues-open-button";
const MORE_ENTRY = "more-open-button";
const MORE_POPUP = "more-menu-popup";
/** `lit` 是正在看这一页时底栏上亮着的按钮。 */
const PAGES: Readonly<Record<BoardPage, { readonly entry: string; readonly lit: string; readonly view: string }>> = {
  devices: { entry: "devices-open-button", lit: MORE_ENTRY, view: "devices-view" },
  issues: { entry: ISSUES_ENTRY, lit: ISSUES_ENTRY, view: "sidebar-issues-page" },
  ci: { entry: "ci-open-button", lit: MORE_ENTRY, view: "sidebar-ci-page" },
  quota: { entry: "quota-open-button", lit: MORE_ENTRY, view: "quota-page" },
};
const PAGE_NAMES = ["devices", "issues", "ci", "quota"] as const;
const LOCALE_ENTRY = "locale-toggle";
const DRAWER = "mobile-drawer-content";
const DRAWER_TRIGGER = "mobile-drawer-trigger";

function shown(testId: string, root: HTMLElement = document.body): HTMLElement | null {
  const [found, ...extra] = within(root).queryAllByTestId(testId).filter((el) => el.closest('[hidden], [aria-hidden="true"], [inert]') === null);
  if (extra.length > 0) throw new Error(`expected one shown "${testId}", found ${String(extra.length + 1)}`);
  return found ?? null;
}

/** 这一页开着没有。抽屉拉开时底下那页会带上 aria-hidden，它仍算开着。 */
function openedView(page: BoardPage): HTMLElement | null {
  const view = screen.queryByTestId(PAGES[page].view);
  return view === null || view.closest("[hidden]") !== null ? null : view;
}

/** 看得见就马上给，不等定时器：假时钟下也能用。 */
async function reach(testId: string, root: HTMLElement): Promise<HTMLElement> {
  const ready = shown(testId, root);
  if (ready !== null) return ready;
  return waitFor(() => {
    const found = shown(testId, root);
    if (found === null) throw new Error(`no shown entry "${testId}"`);
    return found;
  });
}

/** 走到一个入口：对话页和普通终端页先用三条杠拉出抽屉；收在「更多」里的再点开「更多」。`root` 只管底栏，弹层挂在页面最外面。 */
async function reachEntry(press: PressElement, entryId: string, root: HTMLElement): Promise<HTMLElement> {
  const open = shown(entryId);
  if (open !== null) return open;
  const barEntry = entryId === ISSUES_ENTRY ? ISSUES_ENTRY : MORE_ENTRY;
  const trigger = shown(barEntry, root) === null && shown(DRAWER) === null ? shown(DRAWER_TRIGGER) : null;
  if (trigger !== null) await press(trigger);
  const reached = await reach(barEntry, root);
  if (barEntry === entryId) return reached;
  await press(reached);
  return reach(entryId, document.body);
}

/** 打开一页，等它显示、底栏上对应的按钮亮起、抽屉和「更多」收起，返回这一页。`root` 限定在哪里找底栏。 */
export async function openBoardPage(press: PressElement, page: BoardPage, root: HTMLElement = document.body): Promise<HTMLElement> {
  if (openedView(page) !== null) throw new Error(`page "${page}" is already open: pressing its entry could close it`);
  const { entry, lit } = PAGES[page];
  await press(await reachEntry(press, entry, root));
  return waitFor(() => {
    const view = openedView(page);
    if (view === null) throw new Error(`page "${page}" is not shown`);
    expect(screen.queryByTestId(DRAWER), "drawer closes after opening a page").toBeNull();
    expect(screen.queryByTestId(MORE_POPUP), "the more menu closes after opening a page").toBeNull();
    expect(shown(lit)?.getAttribute("aria-pressed"), `entry of page "${page}" is pressed`).toBe("true");
    return view;
  });
}

/** 收起正开着的那一页：手机上点「对话」回对话列表，电脑上再点一次它的入口、回到原来的主区。
 * 从抽屉里点的要等抽屉收起；不经抽屉的点完页面就该没了，不等。 */
export async function backToBoardList(press: PressElement): Promise<void> {
  const page = PAGE_NAMES.find((name) => openedView(name) !== null);
  if (page === undefined) throw new Error("no page is open");
  const entry = shown(CONVERSATIONS_ENTRY) ?? await reachEntry(press, PAGES[page].entry, document.body);
  const inDrawer = entry.closest(`[data-testid="${DRAWER}"]`) !== null;
  await press(entry);
  const expectClosed = (): void => {
    expect(screen.queryByTestId(PAGES[page].view), `page "${page}" is closed`).toBeNull();
    expect(screen.queryByTestId(DRAWER), "drawer closes after leaving a page").toBeNull();
  };
  if (inDrawer) await waitFor(expectClosed);
  else expectClosed();
}

/** 点开底栏上的「更多」，返回那一层。 */
export async function openMoreMenu(press: PressElement, root: HTMLElement = document.body): Promise<HTMLElement> {
  await press(await reach(MORE_ENTRY, root));
  return reach(MORE_POPUP, document.body);
}

/** 「更多」里从上到下每一行的字；切换语言那行有两段，名字和右边的小字各算一段。 */
export function moreMenuTexts(popup: HTMLElement): string[] {
  return within(popup).getAllByRole("menuitem").flatMap((row) => Array.from(row.querySelectorAll("span"), (el) => el.textContent.trim()));
}

/** 切换界面语言。抽屉开着的话，切完照旧开着。 */
export async function switchBoardLocale(press: PressElement): Promise<void> {
  await press(await reachEntry(press, LOCALE_ENTRY, document.body));
}

/** 等看板的底栏出来。 */
export async function waitForBoardEntries(): Promise<void> {
  await screen.findByTestId(MORE_ENTRY);
}
