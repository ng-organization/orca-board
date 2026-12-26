import { afterEach, expect, it } from "vitest";
import { stopStalledScenes } from "./board-stalled-test-fixture.ts";
import { isAmberColor } from "./board-u10-project-cards-dom-test-fixture.ts";
import {
  readProjectHeaderFacts,
  readWaitingAndStalledColors,
  setProjectExpanded,
  withBackgroundCommandScene,
  withWorkingCountScene,
  type ViewMode,
} from "./project-working-count-test-fixture.ts";
import { MIN, NOW } from "./watchdog-1168-test-fixture.ts";

afterEach(stopStalledScenes);

const PROJECT_NAME = "widgets";
const LONG_PROJECT_NAME = "very-long-project-name-for-truncation-verification-across-narrow-phone-and-desktop-sidebars";
const WAIT = { timeout: 6_000, interval: 200 } as const;
const MODES: readonly ViewMode[] = ["desktop", "phone"];

it.each(MODES)(
  "%s（中文）：收起与展开都显示「2 / 5」、不换行不被截，屏幕上只有图标和数字，读屏含「处理中」",
  async (mode) => {
    await withWorkingCountScene(
      { stalledMinutes: 65, clockNowMs: NOW + 20_000 },
      async ({ openPage }) => {
        const page = await openPage(mode, "zh-CN");
        await setProjectExpanded(page, mode, PROJECT_NAME, false);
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

        await setProjectExpanded(page, mode, PROJECT_NAME, true);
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

it.each(MODES)(
  "%s（中文）：长项目名确实被截断且旁边有「1 个等你」时，处理中和总数只占一行、完整落在标题行内",
  async (mode) => {
    await withWorkingCountScene(
      { stalledMinutes: 65, clockNowMs: NOW + 20_000, projectName: LONG_PROJECT_NAME },
      async ({ openPage }) => {
        const page = await openPage(mode, "zh-CN");
        await expect
          .poll(async () => (await readProjectHeaderFacts(page, mode, LONG_PROJECT_NAME))?.visibleCountText ?? "", WAIT)
          .toBe("2 / 5");

        const facts = await readProjectHeaderFacts(page, mode, LONG_PROJECT_NAME);
        expect(facts?.waitingBadgeText).toContain("1 个等你");
        expect(facts?.titleTruncated).toBe(true);
        expect(facts?.countWraps).toBe(false);
        expect(facts?.countClipped).toBe(false);
        expect(facts?.headerFits).toBe(true);
        expect(facts?.pageOverflow).toBe(false);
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
    { stalledMinutes: 19, clockNowMs: NOW + 20_000 },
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
      await setProjectExpanded(desktopPage, "desktop", PROJECT_NAME, true);
      await expect
        .poll(async () => {
          const colors = await readWaitingAndStalledColors(desktopPage, "desktop", "等你回应", "停住");
          return colors.waitingOwnerColor !== null && colors.stalledColor !== null;
        }, WAIT)
        .toBe(true);
      const desktopColors = await readWaitingAndStalledColors(desktopPage, "desktop", "等你回应", "停住");

      const phonePage = await openPage("phone", "zh-CN");
      await setProjectExpanded(phonePage, "phone", PROJECT_NAME, true);
      await expect
        .poll(async () => {
          const colors = await readWaitingAndStalledColors(phonePage, "phone", "等你回应", "停住");
          return colors.waitingOwnerColor !== null && colors.stalledColor !== null;
        }, WAIT)
        .toBe(true);
      const phoneColors = await readWaitingAndStalledColors(phonePage, "phone", "等你回应", "停住");

      expect(phoneColors.waitingOwnerColor).not.toBeNull();
      expect(desktopColors.waitingOwnerColor).toBe(phoneColors.waitingOwnerColor);
      expect(isAmberColor(desktopColors.waitingOwnerColor)).toBe(true);
      expect(isAmberColor(phoneColors.waitingOwnerColor)).toBe(true);
      expect(desktopColors.stalledColor).not.toBeNull();
      expect(desktopColors.stalledColor).not.toBe(desktopColors.waitingOwnerColor);
      expect(phoneColors.stalledColor).not.toBeNull();
      expect(phoneColors.stalledColor).not.toBe(phoneColors.waitingOwnerColor);
    },
  );
});

function parseWorkingNumber(visibleText: string): number {
  const pairMatch = /^(\d+)\s*\/\s*(\d+)$/u.exec(visibleText);
  if (pairMatch?.[1] !== undefined) return Number.parseInt(pairMatch[1], 10);
  if (/^\d+$/u.test(visibleText)) return 0;
  throw new Error(`Unexpected project count text: "${visibleText}"`);
}

it("终端报停着或说完了但还有后台命令在跑：计入处理中且圆环在转，后台命令完成后不刷新减数并停转", async () => {
  await withBackgroundCommandScene(
    [
      {
        address: "t1",
        name: "worker-bg-idle",
        status: { state: "idle", app: "claude-code", msg: "Waiting for background command" },
        records: { "bg-build": { state: "working", app: "claude-code", title: "Build check" } },
      },
      {
        address: "t2",
        name: "worker-bg-done",
        status: { state: "done", app: "claude-code", msg: "Turn finished" },
        records: { "bg-test": { state: "working", app: "claude-code", title: "Unit suite" } },
      },
      {
        address: "t3",
        name: "worker-ready",
        status: { state: "idle", app: "claude-code", msg: "Ready" },
      },
    ],
    async ({ core, openPage }) => {
      const page = await openPage("desktop", "zh-CN");
      await setProjectExpanded(page, "desktop", PROJECT_NAME, true);

      await expect
        .poll(async () => (await readProjectHeaderFacts(page, "desktop", PROJECT_NAME))?.visibleCountText ?? "", WAIT)
        .toBe("2 / 3");
      const initial = await readProjectHeaderFacts(page, "desktop", PROJECT_NAME);
      expect(initial?.hasSpinner).toBe(true);
      expect(initial?.spinningRowCount).toBe(2);

      await core.reportStatus("t1", {
        status: { state: "idle", app: "claude-code", msg: "Build done" },
      });
      await expect
        .poll(async () => {
          const facts = await readProjectHeaderFacts(page, "desktop", PROJECT_NAME);
          return `${facts?.visibleCountText ?? ""}|${String(facts?.spinningRowCount ?? -1)}`;
        }, WAIT)
        .toBe("1 / 3|1");

      await core.reportStatus("t2", {
        status: { state: "done", app: "claude-code", msg: "All done" },
        records: { "bg-test": { state: "done", app: "claude-code", title: "Unit suite" } },
      });
      await expect
        .poll(async () => {
          const facts = await readProjectHeaderFacts(page, "desktop", PROJECT_NAME);
          return `${facts?.visibleCountText ?? ""}|${String(facts?.spinningRowCount ?? -1)}|${String(facts?.hasSpinner ?? true)}`;
        }, WAIT)
        .toBe("3|0|false");
    },
  );
});

it("后台命令场景下，标题上的处理中人数与同一画面转着的圆环数恒相等（同一判断）", async () => {
  await withBackgroundCommandScene(
    [
      {
        address: "t1",
        name: "worker-bg-only",
        status: { state: "done", app: "claude-code", msg: "Waiting for background command" },
        records: { "bg-lint": { state: "working", app: "claude-code", title: "Run checks" } },
      },
      {
        address: "t2",
        name: "worker-active",
        status: { state: "working", app: "claude-code", msg: "Editing files" },
      },
      {
        address: "t3",
        name: "worker-done",
        status: { state: "idle", app: "claude-code", msg: "Ready" },
      },
    ],
    async ({ openPage }) => {
      const page = await openPage("desktop", "zh-CN");
      await setProjectExpanded(page, "desktop", PROJECT_NAME, true);

      await expect
        .poll(async () => (await readProjectHeaderFacts(page, "desktop", PROJECT_NAME))?.visibleCountText ?? "", WAIT)
        .toBe("2 / 3");
      const facts = await readProjectHeaderFacts(page, "desktop", PROJECT_NAME);
      expect(facts?.spinningRowCount).toBe(2);
      expect(parseWorkingNumber(facts?.visibleCountText ?? "")).toBe(facts?.spinningRowCount);
    },
  );
});
