import { expect, it } from "vitest";
import {
  NEW_AI_NAME,
  goOffline,
  goOnline,
  openAi,
  readOfflineNotices,
  withOfflineBoard,
} from "./board-offline-notice-test-fixture.ts";

// #574 / #653（U16 改写，1280×800，中文）：掐断事件流后出现断网细横幅且发话框禁用；断开期间后台多了一个 AI；
// 放回事件流后，断网细横幅消失、输入框恢复可用，新 AI 出现在看板的列表里。
const WIDE = { width: 1280, height: 800 } as const;

it("#574 验收 2（U16 细横幅）：后台回来后断网横幅消失、输入框恢复可用，断开期间新增的 AI 同步显示", async () => {
  await withOfflineBoard(async ({ proxy, openBoard, addAiWhileAway }) => {
    const page = await openBoard({ viewport: WIDE, locale: "zh-CN" });
    await openAi(page, "m1:t1");
    const newAi = page
      .locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]')
      .filter({ visible: true })
      .first()
      .getByText(NEW_AI_NAME, { exact: true });
    expect(await newAi.count(), "断开前列表里还没有新 AI").toBe(0);

    await goOffline(page, proxy, 3);
    await addAiWhileAway();
    await expect.poll(async () => (await readOfflineNotices(page)).length, {
      message: "断开 3 分钟：页面上出现断网细横幅", timeout: 5_000,
    }).toBe(1);
    expect(await page.getByTestId("composer-textarea").isDisabled(), "断开期间输入框禁用").toBe(true);

    await goOnline(page, proxy);
    await expect.poll(async () => readOfflineNotices(page), {
      message: "后台回来后断网细横幅消失", timeout: 10_000,
    }).toEqual([]);
    await expect.poll(async () => page.getByTestId("composer-textarea").isDisabled(), {
      message: "后台回来后输入框恢复可用", timeout: 5_000,
    }).toBe(false);
    await expect.poll(() => newAi.first().isVisible(), {
      message: `后台回来后断开期间新出现的 AI「${NEW_AI_NAME}」显示在列表里`, timeout: 10_000,
    }).toBe(true);
  });
});
