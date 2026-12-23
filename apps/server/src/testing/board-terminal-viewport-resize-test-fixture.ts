// #625 看板终端画面改尺寸的测试用：手机上从抽屉离开终端画面。
import type { Page } from "playwright-core";
import { openBoardPage } from "./board-open-page-test-fixture.ts";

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
