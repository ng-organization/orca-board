import { expect, it } from "vitest";
import {
  NEW_AI_NAME,
  goOffline,
  goOnline,
  readOfflineNotices,
  withOfflineBoard,
} from "./board-offline-notice-test-fixture.ts";

// #574 验收标准第 2 条（1280×800，中文）：掐断事件流、出现离线提示；断开期间后台多了一个 AI（假核心冒出来，
// 等到后台自己的 AI 列表里有它）；放回事件流后，离线提示消失，新 AI 出现在看板的列表里。
const WIDE = { width: 1280, height: 800 } as const;

it("#574 验收 2 后台回来后离线提示消失，断开期间新出现的 AI 显示出来", async () => {
  await withOfflineBoard(async ({ proxy, openBoard, addAiWhileAway }) => {
    const page = await openBoard({ viewport: WIDE, locale: "zh-CN" });
    const newAi = page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().getByText(NEW_AI_NAME, { exact: true });
    expect(await newAi.count(), "断开前列表里还没有新 AI").toBe(0);

    await goOffline(page, proxy, 3);
    await addAiWhileAway();
    await expect.poll(async () => (await readOfflineNotices(page)).length, {
      message: "断开 3 分钟：页面上出现离线提示（看得见的 role=status，字里有 Tailscale）", timeout: 5_000,
    }).toBeGreaterThan(0);

    await goOnline(page, proxy);
    await expect.poll(async () => readOfflineNotices(page), {
      message: "后台回来后离线提示消失", timeout: 10_000,
    }).toEqual([]);
    await expect.poll(() => newAi.first().isVisible(), {
      message: `后台回来后断开期间新出现的 AI「${NEW_AI_NAME}」显示在列表里`, timeout: 10_000,
    }).toBe(true);
  });
});
