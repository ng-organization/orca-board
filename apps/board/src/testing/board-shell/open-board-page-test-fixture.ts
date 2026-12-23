// 「打开某页」只写在这一处（组件测试）：打开设备、工单、CI、额度，切换界面语言，回对话列表。
// 底栏换排法时只改这份。真浏览器测试用的是 apps/server/src/testing/board-open-page-test-fixture.ts。
// 手机上底栏只在满屏列表和抽屉里：别的页先拉出抽屉再点，抽屉已经开着就直接用。
import { screen, waitFor, within } from "@testing-library/react";
import { expect } from "vitest";

export type BoardPage = "devices" | "issues" | "ci" | "quota";
/** 怎么点由测试定：鼠标点、手指点，或假时钟下的 fireEvent。 */
export type PressElement = (target: HTMLElement) => unknown;

const PAGES: Readonly<Record<BoardPage, { readonly entry: string; readonly view: string }>> = {
  devices: { entry: "devices-open-button", view: "devices-view" },
  issues: { entry: "issues-open-button", view: "sidebar-issues-page" },
  ci: { entry: "ci-open-button", view: "sidebar-ci-page" },
  quota: { entry: "quota-open-button", view: "quota-page" },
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

/** 入口已经在就马上给，不等定时器：假时钟下也能用。 */
async function reachEntry(press: PressElement, entryId: string, root: HTMLElement): Promise<HTMLElement> {
  const ready = shown(entryId, root);
  if (ready !== null) return ready;
  const trigger = shown(DRAWER) === null ? shown(DRAWER_TRIGGER) : null;
  if (trigger !== null) await press(trigger);
  return waitFor(() => {
    const entry = shown(entryId, root);
    if (entry === null) throw new Error(`no shown entry "${entryId}"`);
    return entry;
  });
}

/** 打开一页，等它显示、入口亮起、抽屉收起，返回这一页。电脑左栏里一定查亮起；手机上点完入口就不在了，还在才查。`root` 限定在哪里找入口。 */
export async function openBoardPage(press: PressElement, page: BoardPage, root: HTMLElement = document.body): Promise<HTMLElement> {
  if (openedView(page) !== null) throw new Error(`page "${page}" is already open: pressing its entry would close it`);
  const entry = await reachEntry(press, PAGES[page].entry, root);
  const inSidebar = entry.closest("aside.board-sidebar") !== null;
  await press(entry);
  return waitFor(() => {
    const view = openedView(page);
    if (view === null) throw new Error(`page "${page}" is not shown`);
    if (inSidebar || entry.isConnected) expect(entry.getAttribute("aria-pressed"), `entry of page "${page}" is pressed`).toBe("true");
    expect(screen.queryByTestId(DRAWER), "drawer closes after opening a page").toBeNull();
    return view;
  });
}

/** 收起正开着的那一页，回到对话列表（手机）或原来的主区（电脑）。眼下的做法是再点一次它的入口。
 * 从抽屉里点的要等抽屉收起；不经抽屉的点完页面就该没了，不等。 */
export async function backToBoardList(press: PressElement): Promise<void> {
  const page = PAGE_NAMES.find((name) => openedView(name) !== null);
  if (page === undefined) throw new Error("no page is open");
  const entry = await reachEntry(press, PAGES[page].entry, document.body);
  const inDrawer = entry.closest(`[data-testid="${DRAWER}"]`) !== null;
  await press(entry);
  const expectClosed = (): void => {
    expect(screen.queryByTestId(PAGES[page].view), `page "${page}" is closed`).toBeNull();
    expect(screen.queryByTestId(DRAWER), "drawer closes after leaving a page").toBeNull();
  };
  if (inDrawer) await waitFor(expectClosed);
  else expectClosed();
}

/** 切换界面语言。抽屉开着的话，切完照旧开着。 */
export async function switchBoardLocale(press: PressElement): Promise<void> {
  await press(await reachEntry(press, LOCALE_ENTRY, document.body));
}

/** 等看板的底栏出来。 */
export async function waitForBoardEntries(): Promise<void> {
  await screen.findByTestId(LOCALE_ENTRY);
}
