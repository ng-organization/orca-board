// 浏览器验收测试：看板左栏项目标题右边显示处理中人数、实时更新与停住减数、收起展开一致、
// 旁边有「1 个等你」不换行不被截、中英文读屏念得到「处理中」与两个数、
// 以及「等你回应」在电脑和手机上颜色一致而停住仍是灰字。
// 留白：「这一轮说完了、只挂着后台命令空等的」算不算处理中口径还在核，暂不覆盖。
import { afterEach, expect, it } from "vitest";
import { stopStalledScenes } from "./board-stalled-test-fixture.ts";
import {
  readProjectHeaderFacts,
  readWaitingAndStalledColors,
  toggleProjectCard,
  withWorkingCountScene,
  type ViewMode,
} from "./project-working-count-test-fixture.ts";
import { MIN, NOW } from "./watchdog-1168-test-fixture.ts";

afterEach(stopStalledScenes);

const PROJECT_NAME = "widgets";
const WAIT = { timeout: 6_000, interval: 200 } as const;
const MODES: readonly ViewMode[] = ["desktop", "phone"];

it.each(MODES)(
  "%s（中文）：收起与展开都显示「2 / 5」、不换行不被截，屏幕上只有图标和数字，读屏含「处理中」",
  async (mode) => {
    await withWorkingCountScene(
      { stalledMinutes: 65, clockNowMs: NOW + 20_000 },
      async ({ openPage }) => {
        const page = await openPage(mode, "zh-CN");
        await expect
          .poll(async () => {
            const facts = await readProjectHeaderFacts(page, mode, PROJECT_NAME);
            return facts?.visibleCountText ?? "";
          }, WAIT)
          .toBe("2 / 5");

        const collapsed = await readProjectHeaderFacts(page, mode, PROJECT_NAME);
        expect(collapsed?.hasSpinner).toBe(true);
        expect(collapsed?.spinnerAriaHidden).toBe("true");
        expect(collapsed?.accessibleCountText).toContain("处理中");
        expect(collapsed?.accessibleCountText).toContain("2");
        expect(collapsed?.accessibleCountText).toContain("5");
        expect(collapsed?.waitingBadgeText).toContain("1 个等你");
        expect(collapsed?.countWraps).toBe(false);
        expect(collapsed?.countClipped).toBe(false);
        expect(collapsed?.headerFits).toBe(true);
        expect(collapsed?.pageOverflow).toBe(false);

        await toggleProjectCard(page, mode, PROJECT_NAME);
        await expect
          .poll(async () => (await readProjectHeaderFacts(page, mode, PROJECT_NAME))?.spinningRowCount ?? -1, WAIT)
          .toBe(2);

        const expanded = await readProjectHeaderFacts(page, mode, PROJECT_NAME);
        expect(expanded?.visibleCountText).toBe(collapsed?.visibleCountText);
        expect(expanded?.countWraps).toBe(false);
        expect(expanded?.countClipped).toBe(false);
        expect(expanded?.pageOverflow).toBe(false);
      },
    );
  },
);

it("桌面英文：屏幕上只留「2 / 5」和图标，读屏念得到 Processing 和两个数", async () => {
  await withWorkingCountScene(
    { stalledMinutes: 65, clockNowMs: NOW + 20_000 },
    async ({ openPage }) => {
      const page = await openPage("desktop", "en");
      await expect
        .poll(async () => (await readProjectHeaderFacts(page, "desktop", PROJECT_NAME))?.visibleCountText ?? "", WAIT)
        .toBe("2 / 5");

      const facts = await readProjectHeaderFacts(page, "desktop", PROJECT_NAME);
      expect(facts?.hasSpinner).toBe(true);
      expect(facts?.spinnerAriaHidden).toBe("true");
      expect(facts?.accessibleCountText).toContain("Processing");
      expect(facts?.accessibleCountText).toContain("2");
      expect(facts?.accessibleCountText).toContain("5");
    },
  );
});

it("页面开着过了停住时限、中间无新消息：前一个数自己减下来", async () => {
  await withWorkingCountScene(
    { stalledMinutes: 59, clockNowMs: NOW + 20_000 },
    async ({ rig, openPage }) => {
      const page = await openPage("desktop", "zh-CN");
      await expect
        .poll(async () => (await readProjectHeaderFacts(page, "desktop", PROJECT_NAME))?.visibleCountText ?? "", WAIT)
        .toBe("3 / 5");

      rig.scene.core.clock.nowMs = NOW + 20_000 + 2 * MIN;
      await rig.server.boardService.pollMachinesOnce();
      await expect
        .poll(async () => (await readProjectHeaderFacts(page, "desktop", PROJECT_NAME))?.visibleCountText ?? "", WAIT)
        .toBe("2 / 5");
    },
  );
});

it("「等你回应」在电脑和手机上的颜色相等，停住那行仍是灰字", async () => {
  await withWorkingCountScene(
    { stalledMinutes: 65, clockNowMs: NOW + 20_000 },
    async ({ openPage }) => {
      const desktopPage = await openPage("desktop", "zh-CN");
      await toggleProjectCard(desktopPage, "desktop", PROJECT_NAME);
      const desktopColors = await readWaitingAndStalledColors(desktopPage, "desktop", "等你回应", "停住");

      const phonePage = await openPage("phone", "zh-CN");
      await toggleProjectCard(phonePage, "phone", PROJECT_NAME);
      const phoneColors = await readWaitingAndStalledColors(phonePage, "phone", "等你回应", "停住");

      expect(phoneColors.waitingOwnerColor).not.toBeNull();
      expect(desktopColors.waitingOwnerColor).toBe(phoneColors.waitingOwnerColor);
      expect(desktopColors.stalledColor).not.toBeNull();
      expect(desktopColors.stalledColor).not.toBe(desktopColors.waitingOwnerColor);
      expect(phoneColors.stalledColor).not.toBeNull();
      expect(phoneColors.stalledColor).not.toBe(phoneColors.waitingOwnerColor);
    },
  );
});
