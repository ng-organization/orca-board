import type { Locator, Page } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { drawerBar, pageBar, popupOf, settleMotion, startBottomBarBoard } from "./board-bottom-bar-test-fixture.ts";

// 窄屏上用鼠标（平板接触控板、电脑上拉窄的窗口）按住「更多」久一点再松手：弹层留着，不会误选升到指针底下的那一项。
// 弹层库按下满 200 毫秒以后，在哪一项上松手就算选了哪一项，所以按住 400 毫秒。

const HOLD_MS = 400;

let board: Awaited<ReturnType<typeof startBottomBarBoard>> | null = null;
beforeAll(async () => { board = await startBottomBarBoard(); });
afterAll(async () => { await board?.close(); });

async function openPhone(): Promise<Page> {
  if (board === null) throw new Error("the board did not start");
  return board.openPhone();
}

async function holdMore(page: Page, bar: Locator): Promise<void> {
  const box = await bar.getByTestId("more-open-button").boundingBox();
  if (box === null) throw new Error("the more button is not on screen");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  const holdStart = await page.evaluate(() => performance.now());
  await page.waitForFunction(({ start, ms }) => performance.now() - start >= ms, { start: holdStart, ms: HOLD_MS });
  await page.mouse.up();
  await settleMotion(page);
}

async function expectStillOpen(page: Page, bar: Locator): Promise<void> {
  expect(await popupOf(page).count(), "「更多」还开着").toBe(1);
  expect(await popupOf(page).innerText(), "语言没被切掉").toContain("切换界面语言");
  expect(await bar.getByTestId("more-open-button").textContent()).toBe("更多");
}

it.each([390, 800])("%s 宽：鼠标按住「更多」400 毫秒再松手，弹层留着、语言不变；再正常点一项照样选中", async (width) => {
  const page = await openPhone();
  await page.setViewportSize({ width, height: 844 });
  await settleMotion(page);
  await holdMore(page, pageBar(page));
  await expectStillOpen(page, pageBar(page));

  await popupOf(page).getByTestId("ci-open-button").click();
  await popupOf(page).waitFor({ state: "detached" });
  await page.getByTestId("sidebar-ci-page").waitFor({ state: "visible" });
  expect(await popupOf(page).count(), "选中以后弹层收起").toBe(0);
});

it("抽屉里：鼠标按住「更多」400 毫秒再松手，弹层和抽屉都留着", async () => {
  const page = await openPhone();
  const list = page.getByTestId("project-list");
  const collapsed = list.locator('[data-testid^="project-row-"] [aria-expanded="false"]').first();
  if ((await collapsed.count()) > 0) await collapsed.tap();
  await list.getByText("ai-1", { exact: true }).tap();
  await page.getByTestId("mobile-drawer-trigger").tap();
  await settleMotion(page);
  await holdMore(page, drawerBar(page));
  await expectStillOpen(page, drawerBar(page));
  expect(await page.getByTestId("mobile-drawer-content").count(), "抽屉还开着").toBe(1);
});
