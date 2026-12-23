// #625 看板终端画面改尺寸的测试用：从列表打开一个终端的画面，从手机抽屉离开它。
import type { Page } from "playwright-core";
import { openBoardPage } from "./board-open-page-test-fixture.ts";

export async function openPlainFromList(page: Page, name: string): Promise<void> {
  const list = page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first();
  await list.waitFor({ state: "visible" });
  const collapsed = list.locator('[data-testid^="project-row-"] [aria-expanded="false"]').first();
  if ((await collapsed.count()) > 0) await collapsed.click();
  const toggle = list.locator('[data-testid^="plain-terminals-toggle-"]').first();
  await toggle.waitFor({ state: "visible" });
  if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
  await list.getByRole("button", { name: `查看终端 ${name} 的画面` }).click();
}

export async function leaveMobileTerminalViaDrawer(page: Page, toAgentAddress?: string): Promise<void> {
  if (toAgentAddress === undefined) {
    await openBoardPage(page, "devices", { entryMs: null, pageMs: null });
    await page.getByTestId("terminal-screen-view").waitFor({ state: "hidden" });
    return;
  }
  const trigger = page.getByTestId("mobile-drawer-trigger");
  await trigger.waitFor({ state: "visible" });
  await trigger.click();
  const drawer = page.getByTestId("mobile-drawer-content");
  await drawer.waitFor({ state: "visible" });
  await drawer.getByTestId(`agent-open-m1:${toAgentAddress}`).click();
  await page.getByTestId("terminal-screen-view").waitFor({ state: "hidden" });
}
