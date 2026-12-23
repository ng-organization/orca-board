import type { Page } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { expandCollapsedProjects } from "../board-browser-test-fixture.ts";
import { U15_SAFE_BOTTOM_PX, U15_SAFE_TOP_PX, setMockVisualViewportHeight, setSafeAreaInsets } from "../board-u15-test-fixture.ts";
import { PHONE, drawerBar, pageBar, settleMotion, startBottomBarBoard, tapIn } from "./board-bottom-bar-test-fixture.ts";

// 从对话页的抽屉回满屏列表后焦点在哪；手机键盘弹起时底栏连同它让的底部安全区一起收掉。

const KEYBOARD_VISIBLE_HEIGHT = 508;

let board: Awaited<ReturnType<typeof startBottomBarBoard>> | null = null;
beforeAll(async () => { board = await startBottomBarBoard(); });
afterAll(async () => { await board?.close(); });

async function openPhone(): Promise<Page> {
  if (board === null) throw new Error("the board did not start");
  return board.openPhone();
}

it.each(["鼠标", "键盘"])("从对话页拉出列表，用%s点「对话」：回到满屏列表，焦点在页面底栏的「对话」上", async (how) => {
  const page = await openPhone();
  const list = page.getByTestId("project-list");
  await expandCollapsedProjects(list);
  await list.getByText("ai-1", { exact: true }).tap();
  await page.getByTestId("conversation-view").waitFor({ state: "visible" });
  await page.getByTestId("mobile-drawer-trigger").click();
  await settleMotion(page);
  const target = drawerBar(page).getByTestId("conversations-open-button");
  if (how === "鼠标") await target.click();
  else await target.press("Enter");

  await page.getByTestId("mobile-drawer-content").waitFor({ state: "detached" });
  await pageBar(page).waitFor({ state: "visible" });
  const focused = pageBar(page).locator('[data-testid="conversations-open-button"]:focus');
  await expect.poll(() => focused.count(), { message: "焦点在页面底栏的「对话」上" }).toBe(1);
  expect(await page.getByTestId("conversation-view").count()).toBe(0);
});

it("键盘弹起时底栏不留空：页面内容一直铺到键盘上沿，键盘收了底栏照样让开安全区", async () => {
  const page = await openPhone();
  await setSafeAreaInsets(page, U15_SAFE_TOP_PX, U15_SAFE_BOTTOM_PX);
  await tapIn(pageBar(page), "issues-open-button");
  const contentBottom = async (): Promise<number> => {
    const box = await page.locator(".main-subpage-view").filter({ visible: true }).boundingBox();
    return Math.round((box?.y ?? 0) + (box?.height ?? 0));
  };
  await setMockVisualViewportHeight(page, KEYBOARD_VISIBLE_HEIGHT);
  await expect.poll(() => pageBar(page).count()).toBe(0);
  await expect.poll(contentBottom, { message: "内容铺到键盘上沿" }).toBe(KEYBOARD_VISIBLE_HEIGHT);

  await setMockVisualViewportHeight(page, PHONE.height);
  await expect.poll(() => pageBar(page).count()).toBe(1);
  await expect.poll(contentBottom).toBeLessThan(PHONE.height - U15_SAFE_BOTTOM_PX);
});
