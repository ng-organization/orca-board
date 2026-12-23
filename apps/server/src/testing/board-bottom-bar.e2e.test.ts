import type { Locator, Page } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { expandCollapsedProjects, withBoardBrowserContext } from "../board-browser-test-fixture.ts";
import { settleFrames } from "../board-composer-test-fixture.ts";
import { dispatchRealTouchSwipe } from "../board-swipe-open-drawer-test-fixture.ts";
import { U15_SAFE_BOTTOM_PX, U15_SAFE_TOP_PX, setMockVisualViewportHeight, setSafeAreaInsets } from "../board-u15-test-fixture.ts";
import {
  DESKTOP, PHONE, buildWiredPage, drawerBar, measureBar, measurePopup, pageBar, popupOf, readPageEnd, settleMotion, showWiredBar,
  startBottomBarBoard, tapIn, tapInMore, type BottomBarBoard, type MeasuredBar, type MeasuredPopup,
} from "./board-bottom-bar-test-fixture.ts";

// 底栏重新排（甲）里要真排版、真手指、真浏览器才看得出的部分：标准 1–8。手机开 hasTouch，一律 .tap()。
// 按钮和顺序、每种页有没有底栏、从每一页到每一页、焦点，在 apps/board/src/agents/shell/ 和 apps/board/src/testing/sidebar-tabs/BoardApp.bottom-bar.test.tsx。
// 真机核对项：底部安全区；键盘弹起时底栏收起、收了再出来。

const WIDTHS = [320, 375, 390] as const;
const LOCALES = ["zh-CN", "en"] as const;
const KEYBOARD_VISIBLE_HEIGHT = 508;
const MIN_TAP = 44;

let board: Awaited<ReturnType<typeof startBottomBarBoard>> | null = null;
let openWiredPage: ((page: Page) => Promise<void>) | null = null;
beforeAll(async () => { board = await startBottomBarBoard(); });
afterAll(async () => { await board?.close(); });
function sharedBoard(): BottomBarBoard {
  if (board === null) throw new Error("the board did not start");
  return board;
}

/** 手机上的一条：一行排完、不折不截不溢出、每个够大、挨着排匀、图标在字上面。 */
function expectPhoneRow(bar: MeasuredBar, ids: readonly string[], where: string): void {
  expect.soft(bar.buttons.map((b) => b.id), `${where}：按钮和顺序`).toEqual(ids);
  expect.soft(bar.pageOverflow, `${where}：页面没有横向溢出`).toBeLessThanOrEqual(0);
  const tops = bar.buttons.map((b) => b.box.top);
  expect.soft(Math.max(...tops) - Math.min(...tops), `${where}：排成一行`).toBeLessThanOrEqual(1);
  bar.buttons.forEach((b, index) => {
    const name = `${where}：「${b.text}」`;
    expect.soft(Math.min(b.box.width, b.box.height), `${name}不小于 44×44（${b.box.width.toFixed(1)}×${b.box.height.toFixed(1)}）`).toBeGreaterThanOrEqual(MIN_TAP - 0.01);
    expect.soft([b.lines, b.clipped], `${name}字一行、没截掉`).toEqual([1, false]);
    expect.soft(b.icon.bottom, `${name}图标在字上面`).toBeLessThanOrEqual(b.label.top + 2);
    const centers = [b.icon, b.label].map((box) => (box.left + box.right) / 2);
    expect.soft(Math.abs((centers[0] ?? 0) - (centers[1] ?? 0)), `${name}图标和字对着中`).toBeLessThanOrEqual(2);
    const previousRight = bar.buttons[index - 1]?.box.right ?? Math.max(0, bar.box.left);
    expect.soft(b.box.left, `${name}不压着左边那个`).toBeGreaterThanOrEqual(previousRight - 0.5);
    expect.soft(b.box.right, `${name}没超出底栏和屏幕`).toBeLessThanOrEqual(Math.min(bar.box.right, bar.viewportWidth) + 0.5);
  });
}

/** 从手机的满屏列表打开第一个 AI 的对话，或那个普通终端。 */
async function openFromList(page: Page, kind: "agent" | "terminal"): Promise<void> {
  const list = page.getByTestId("project-list").filter({ visible: true });
  await expandCollapsedProjects(list);
  if (kind === "agent") {
    await list.getByText("ai-1", { exact: true }).tap();
    await page.getByTestId("conversation-view").waitFor({ state: "visible" });
  } else {
    const group = list.locator('[data-testid^="plain-terminals-toggle-"]');
    if ((await group.getAttribute("aria-expanded")) !== "true") await group.tap();
    await list.getByText("plain-shell", { exact: true }).tap();
    await page.getByTestId("terminal-screen-view").waitFor({ state: "visible" });
  }
  await settleMotion(page);
}

/** 工单页上把第一个项目展开，等工单一条条列出来（已经在工单页）。 */
async function showIssueRows(page: Page): Promise<Locator> {
  const issues = page.getByTestId("sidebar-issues-page").filter({ visible: true });
  const row = issues.getByRole("button", { name: /#1\b/u }).first();
  await issues.locator("h3 button").first().waitFor({ state: "visible" });
  const collapsed = issues.locator('h3 button[aria-expanded="false"]').first();
  if ((await collapsed.count()) > 0) await collapsed.tap();
  await row.waitFor({ state: "visible" });
  return row;
}

async function openFirstIssue(page: Page): Promise<void> {
  await (await showIssueRows(page)).tap();
  await page.getByTestId("issue-detail-view").waitFor({ state: "visible" });
  await expect.poll(() => page.getByTestId("issue-detail-view").innerText()).toContain("Closing comment");
}

async function eachPhoneWidth(page: Page, run: (width: number) => Promise<void>): Promise<void> {
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: PHONE.height });
    await settleMotion(page);
    await run(width);
  }
}

it("标准 1、5 手机：320、375、390 宽，中英文，列表页和拉出来的抽屉里都是一行放得下的三个按钮；切换语言刷新后还记得", async () => {
  const page = await sharedBoard().openPhone();
  const ids = ["conversations-open-button", "issues-open-button", "more-open-button"];
  for (const locale of LOCALES) {
    await eachPhoneWidth(page, async (width) => {
      expectPhoneRow(await measureBar(page, "page"), ids, `${locale} ${String(width)} 列表页`);
    });
    await openFromList(page, "agent");
    await page.getByTestId("mobile-drawer-trigger").tap();
    await drawerBar(page).waitFor({ state: "visible" });
    await eachPhoneWidth(page, async (width) => {
      expectPhoneRow(await measureBar(page, "drawer"), ids, `${locale} ${String(width)} 抽屉`);
    });
    await tapIn(drawerBar(page), "conversations-open-button");
    await pageBar(page).waitFor({ state: "visible" });
    if (locale === "zh-CN") await tapInMore(pageBar(page), "locale-toggle");
  }
  await page.reload();
  await expect.poll(() => pageBar(page).innerText(), { message: "刷新以后还是英文" }).toContain("Conversations");
});

it("标准 1、3、7：真组件接上总览，四个按钮放满，三种宽度、中英文、列表页和抽屉里都放得下，正在看的那个颜色不一样", async () => {
  openWiredPage ??= await buildWiredPage();
  const open = openWiredPage;
  await withBoardBrowserContext({ viewport: { ...PHONE }, hasTouch: true }, async (context) => {
    const page = await context.newPage();
    await open(page);
    const ids = ["conversations-open-button", "overview-open-button", "issues-open-button", "more-open-button"];
    for (const locale of LOCALES) {
      for (const spot of ["page", "drawer"] as const) {
        await showWiredBar(page, spot, { locale, activeEntry: "overview" });
        await eachPhoneWidth(page, async (width) => {
          expectPhoneRow(await measureBar(page, spot), ids, `${locale} ${String(width)} ${spot} 四个放满`);
        });
      }
    }
    await showWiredBar(page, "page", { locale: "zh-CN", activeEntry: "roles" });
    const { buttons } = await measureBar(page, "page");
    const [lit, dim] = [buttons.filter((b) => b.lit), buttons.filter((b) => !b.lit)];
    expect(lit.map((b) => b.id)).toEqual(["more-open-button"]);
    expect(new Set(dim.map((b) => b.color)).size, "没亮的颜色都一样").toBe(1);
    expect(dim.map((b) => b.color), "亮的跟没亮的颜色不同").not.toContain(lit[0]?.color);
  });
});

it("标准 1、4、7 电脑：左栏底下一行「总览、工单、更多」，图标在字左边；「更多」往上弹，每行不矮于 44，点外面和 Esc 都收起", async () => {
  openWiredPage ??= await buildWiredPage();
  const open = openWiredPage;
  await withBoardBrowserContext({ viewport: { ...DESKTOP } }, async (context) => {
    const page = await context.newPage();
    await open(page);
    for (const locale of LOCALES) {
      await showWiredBar(page, "desktop", { locale, activeEntry: "issues" });
      const bar = await measureBar(page, "page");
      expect.soft(bar.buttons.map((b) => b.id)).toEqual(["overview-open-button", "issues-open-button", "more-open-button"]);
      for (const b of bar.buttons) {
        expect.soft([b.lines, b.clipped], `${locale}「${b.text}」一行、没截掉`).toEqual([1, false]);
        expect.soft(b.icon.right, `${locale}「${b.text}」图标在字左边`).toBeLessThanOrEqual(b.label.left + 0.5);
        expect.soft(Math.abs((b.icon.top + b.icon.bottom) - (b.label.top + b.label.bottom)) / 2, `${locale}「${b.text}」图标和字同一行`).toBeLessThanOrEqual(4);
        expect.soft(b.box.right, `${locale}「${b.text}」没超出左栏`).toBeLessThanOrEqual(bar.box.right + 0.5);
      }
    }
  });

  const page = await sharedBoard().openDesktop();
  const more = pageBar(page).getByTestId("more-open-button");
  for (const close of [() => page.keyboard.press("Escape"), () => page.mouse.click(DESKTOP.width - 40, 300)]) {
    await more.click();
    const popup = await measurePopup(page);
    const trigger = await measureBar(page, "page").then(({ box }) => box);
    expect.soft(popup.box.bottom, "弹层在底栏按钮上面").toBeLessThanOrEqual(trigger.bottom - MIN_TAP / 2);
    expect.soft(Math.min(popup.box.top, popup.box.left), "弹层没出屏幕").toBeGreaterThanOrEqual(0);
    expect.soft(popup.box.width, "弹层不是铺满整屏的一条").toBeLessThan(DESKTOP.width / 2);
    expect.soft([popup.title, popup.backdrop, popup.coverage.includes("page")], "电脑上没有标题，后面不压暗").toEqual([null, null, true]);
    for (const row of popup.rows) {
      expect.soft(row.box.height, `电脑 ${row.id} 不矮于 44`).toBeGreaterThanOrEqual(MIN_TAP - 0.01);
      expect.soft([row.lines > 0, row.clipped], `电脑 ${row.id} 字没截掉`).toEqual([true, false]);
    }
    await close();
    await popupOf(page).waitFor({ state: "detached" });
    await expectFocusOnMore(pageBar(page), "电脑上收起以后");
  }
});

async function expectFocusOnMore(bar: Locator, when: string): Promise<void> {
  const focused = bar.locator('[data-testid="more-open-button"]:focus');
  await expect.poll(() => focused.count(), { message: `${when}：焦点在「更多」上` }).toBe(1);
}

/** 手机上的「更多」：贴底、整屏宽、盖住底栏、后面整屏压暗、有标题、每行够高、让开底部安全区。 */
function expectPhoneSheet({ box, rows, separatorTop, title, backdrop, coverage }: MeasuredPopup, width: number, where: string): void {
  expect.soft([box.left, box.right, box.bottom].map(Math.round), `${where}：贴着屏幕左右和底边`).toEqual([0, width, PHONE.height]);
  expect.soft(coverage, `${where}：整屏不是它就是压暗的那层，底栏和页面都点不到`).toEqual(["backdrop", "popup"]);
  const shade = backdrop?.box;
  expect.soft([shade?.left, shade?.top, shade?.right, shade?.bottom].map((n) => Math.round(n ?? -1)), `${where}：压暗的那层铺满整屏`).toEqual([0, 0, width, PHONE.height]);
  expect.soft(backdrop?.color ?? "transparent", `${where}：压暗的那层有颜色`).not.toMatch(/^(?:transparent|rgba\(.*, 0\))$/u);
  expect.soft(title?.text, `${where}：顶上有标题`).toBe("更多");
  expect.soft(title?.bottom, `${where}：标题在第一项上面`).toBeLessThanOrEqual((rows[0]?.box.top ?? 0) + 0.5);
  expect.soft(rows.map((row) => row.id)).toEqual(["ci-open-button", "quota-open-button", "devices-open-button", "locale-toggle"]);
  for (const row of rows) {
    expect.soft(row.box.height, `${where} ${row.id} 不矮于 52`).toBeGreaterThanOrEqual(52 - 0.01);
    expect.soft(row.clipped, `${where} ${row.id} 字没截掉`).toBe(false);
    expect.soft(row.box.bottom, `${where} ${row.id} 让开底部安全区`).toBeLessThanOrEqual(PHONE.height - U15_SAFE_BOTTOM_PX + 0.5);
  }
  expect.soft(rows.map((row) => row.box.top > separatorTop), `${where}：线在设备和切换语言中间`).toEqual([false, false, false, true]);
}

it("标准 4 手机：「更多」从屏幕底下升起，盖住底栏、后面整屏压暗、顶上有标题，每行不矮于 52，让开底部安全区；点外面、按 Esc 收起，还在原来的页", async () => {
  const page = await sharedBoard().openPhone();
  await setSafeAreaInsets(page, U15_SAFE_TOP_PX, U15_SAFE_BOTTOM_PX);
  await tapInMore(pageBar(page), "ci-open-button");
  for (const [width, close] of [[320, () => page.touchscreen.tap(160, 80)], [390, () => page.keyboard.press("Escape")]] as const) {
    await page.setViewportSize({ width, height: PHONE.height });
    await tapIn(pageBar(page), "more-open-button");
    expectPhoneSheet(await measurePopup(page), width, String(width));
    await close();
    await popupOf(page).waitFor({ state: "detached" });
    expect(await page.getByTestId("sidebar-ci-page").isVisible(), "还在 CI 页").toBe(true);
    await expectFocusOnMore(pageBar(page), `${String(width)} 收起以后`);
  }
});

it("标准 1、4 手机：从抽屉里点开「更多」也是整屏宽的一层，抽屉一起压暗；点外面只收「更多」，选了一页抽屉也收，焦点在新那一页的「更多」上", async () => {
  const page = await sharedBoard().openPhone();
  const drawer = page.getByTestId("mobile-drawer-content");
  await openFromList(page, "agent");
  await setSafeAreaInsets(page, U15_SAFE_TOP_PX, U15_SAFE_BOTTOM_PX);
  await page.getByTestId("mobile-drawer-trigger").tap();
  for (const width of [320, PHONE.width]) {
    await page.setViewportSize({ width, height: PHONE.height });
    await tapIn(drawerBar(page), "more-open-button");
    expectPhoneSheet(await measurePopup(page), width, `抽屉 ${String(width)}`);
    await page.touchscreen.tap(width / 2, 80);
    await popupOf(page).waitFor({ state: "detached" });
    expect(await drawer.isVisible(), "抽屉还开着").toBe(true);
    await expectFocusOnMore(drawerBar(page), "抽屉里点外面");
  }
  await tapInMore(drawerBar(page), "devices-open-button");
  await drawer.waitFor({ state: "detached" });
  await page.getByTestId("devices-view").waitFor({ state: "visible" });
  await expectFocusOnMore(pageBar(page), "从抽屉选了设备");
});

const TOUR = [
  ["project-list", null], ["sidebar-issues-page", "issues-open-button"], ["issue-detail-view", null], ["sidebar-ci-page", "ci-open-button"],
  ["quota-page", "quota-open-button"], ["devices-view", "devices-open-button"], ["recent-errors-page", null],
] as const;

async function goOnTour(page: Page, mark: string, entry: string | null): Promise<void> {
  if (mark === "issue-detail-view") await openFirstIssue(page);
  else if (mark === "recent-errors-page") {
    await tapIn(pageBar(page), "conversations-open-button");
    await page.getByTestId("recent-errors-open-button").tap();
  } else if (entry === "issues-open-button") {
    await tapIn(pageBar(page), entry);
    await showIssueRows(page);
  } else if (entry !== null) await tapInMore(pageBar(page), entry);
  await page.getByTestId(mark).filter({ visible: true }).first().waitFor({ state: "visible" });
  await settleMotion(page);
}

it("标准 2、3 手机：用手指走遍每一页，滚到底最后一段字都在底栏上面、没被盖住，底部安全区只让一次；浏览器后退照旧", async () => {
  const page = await sharedBoard().openPhone();
  await expandList(page);
  const historyBefore = await page.evaluate("history.length");
  for (const [mark, entry] of TOUR) {
    await goOnTour(page, mark, entry);
    const gaps: number[] = [];
    const textGaps: number[] = [];
    for (const inset of [0, U15_SAFE_BOTTOM_PX]) {
      await setSafeAreaInsets(page, inset === 0 ? 0 : U15_SAFE_TOP_PX, inset);
      const end = await readPageEnd(page, mark);
      expect.soft(end.scrolled, `${mark}：内容够长，真的滚了`).toBe(true);
      expect.soft(end.textBottom, `${mark}：最后一段「${end.text}」在底栏上面`).toBeLessThanOrEqual(end.barTop + 0.5);
      expect.soft(end.textUncovered, `${mark}：最后一段「${end.text}」没被盖住`).toBe(true);
      const { buttons, viewportHeight } = await measureBar(page, "page");
      textGaps.push(end.barTop - end.textBottom);
      gaps.push(viewportHeight - Math.max(...buttons.map((b) => b.box.bottom)));
    }
    const [without = 0, withInset = 0] = gaps;
    const [textWithout = 0, textWithInset = 0] = textGaps;
    expect.soft(Math.abs(textWithInset - textWithout), `${mark}：底栏让了安全区，内容区不再多留一份`).toBeLessThanOrEqual(1.5);
    expect.soft(withInset, `${mark}：按钮让开底部横条`).toBeGreaterThanOrEqual(U15_SAFE_BOTTOM_PX - 0.5);
    expect.soft(withInset - without, `${mark}：安全区没有让两次`).toBeLessThanOrEqual(U15_SAFE_BOTTOM_PX + 1);
  }
  expect(await page.evaluate("history.length"), "换页不往浏览器历史里加").toBe(historyBefore);
  await page.goBack();
  expect(page.url(), "后退一次就离开看板，跟原来一样").toBe("about:blank");
});

async function expandList(page: Page): Promise<void> {
  const toggle = page.getByTestId("project-list").locator('[data-testid^="project-row-"] [aria-expanded="false"]').first();
  if ((await toggle.count()) > 0) await toggle.tap();
  await settleFrames(page);
}

it("标准 2 手机：在 CI 页往右滑照旧拉出对话列表，底下是同一条底栏，亮着「更多」；从里面点「工单」过去", async () => {
  const page = await sharedBoard().openPhone();
  await tapInMore(pageBar(page), "ci-open-button");
  await page.getByTestId("sidebar-ci-page").waitFor({ state: "visible" });
  await dispatchRealTouchSwipe(page, { fromX: 60, fromY: 500, toX: 260, toY: 502 });
  await drawerBar(page).waitFor({ state: "visible" });
  expect((await measureBar(page, "drawer")).buttons.filter((b) => b.lit).map((b) => b.id)).toEqual(["more-open-button"]);
  await tapIn(drawerBar(page), "issues-open-button");
  await page.getByTestId("mobile-drawer-content").waitFor({ state: "detached" });
  expect(await page.getByTestId("sidebar-issues-page").isVisible()).toBe(true);
});

it("标准 6 手机：键盘弹起时底栏收起、不占地方，键盘收了再出来", async () => {
  const page = await sharedBoard().openPhone();
  await tapIn(pageBar(page), "issues-open-button");
  await page.getByTestId("sidebar-issues-page").waitFor({ state: "visible" });
  for (const round of [1, 2]) {
    await setMockVisualViewportHeight(page, KEYBOARD_VISIBLE_HEIGHT);
    await expect.poll(() => pageBar(page).count(), { message: `第 ${String(round)} 次弹起：底栏收起` }).toBe(0);
    await setMockVisualViewportHeight(page, PHONE.height);
    await expect.poll(() => pageBar(page).count(), { message: `第 ${String(round)} 次收起：底栏出来` }).toBe(1);
  }
  expect((await measureBar(page, "page")).buttons.filter((b) => b.lit).map((b) => b.id)).toEqual(["issues-open-button"]);
});

it.each([["agent", "conversation-view"], ["terminal", "terminal-screen-view"]] as const)("标准 8 手机：%s 的页没有底栏，左上角是三条杠，内容一直铺到屏幕底边", async (kind, mark) => {
  const page = await sharedBoard().openPhone();
  await openFromList(page, kind);
  expect(await page.getByTestId("sidebar-bottom-entries").count(), "没有底栏").toBe(0);
  expect(await page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).count(), "有三条杠").toBe(1);
  const box = await page.getByTestId(mark).boundingBox();
  expect(Math.round((box?.y ?? 0) + (box?.height ?? 0)), "底下没留出底栏的空").toBe(PHONE.height);
});
