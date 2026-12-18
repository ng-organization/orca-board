import { expect, it } from "vitest";
import {
  IDS,
  NAMES,
  PIN_LABEL_KEY,
  expandAllInScope,
  openPinnedRow,
  readOpenDetail,
  waitOpenDetail,
  waitPinnedIds,
  withPinBoard,
  type PinControlPatterns,
} from "./board-pin-sidebar-test-fixture.ts";

// #564 -> #647（决定第 75、81、83、93 条）真浏览器验收测试：
// - 置顶不另分一组（无独立 pinned-section），含置顶项的项目整块按最早 pinnedAt 排在最上并自动展开，
//   项目内部置顶对话/普通终端按 pinnedAt（同时间按 id）排在最上且普通终端无需展开折叠行即可直接点开，刷新和跨浏览器一致；
// - 默认点开最早置顶的 AI/普通终端、无置顶不默认点开、手动切换后不被拉回。
const PIN_PATTERNS: PinControlPatterns = {
  pinOrUnpin: /取消置顶|置顶|unpin|\bpin\b/iu,
  unpinOnly: /取消置顶|unpin/iu,
  pinnedSection: /置顶|pinned/iu,
  excludeOpenAction: /取消置顶|置顶|unpin|\bpin\b|改名|重命名|rename|已读|mark.*read/iu,
};

it("#564-2（决定第 75、81、83、93 条）整块项目与项目内置顶排序、置顶普通终端直接可见可点开、刷新与跨页一致", async () => {
  const expectedOrder = [IDS.betaAi, IDS.betaShell, IDS.alphaAi, IDS.alphaShell];
  await withPinBoard(
    {
      t3: { [PIN_LABEL_KEY]: "1700000001000" },
      t4: { [PIN_LABEL_KEY]: "1700000002000" },
      t1: { [PIN_LABEL_KEY]: "1700000002000" },
      t2: { [PIN_LABEL_KEY]: "1700000003000" },
    },
    async ({ openDesktop }) => {
      const page = await openDesktop("zh-CN");
      const area = await waitPinnedIds(page, "aside.board-sidebar", expectedOrder);
      expect(area.projectOrder).toEqual(["beta-repo", "alpha-repo"]);
      expect(area.pinnedProjects).toEqual(["beta-repo", "alpha-repo"]);

      for (const id of [...expectedOrder, IDS.alphaExtraAi]) {
        const inTree = page.locator(`aside.board-sidebar [data-testid^="project-section-"] [data-terminal-id="${id}"]`);
        expect(await inTree.count(), `终端 ${id} 在项目卡内直接可见`).toBe(1);
      }

      await openPinnedRow(page, "aside.board-sidebar", IDS.alphaShell, PIN_PATTERNS);
      await waitOpenDetail(page, "terminal", NAMES.alphaShell);

      await openPinnedRow(page, "aside.board-sidebar", IDS.alphaAi, PIN_PATTERNS);
      await waitOpenDetail(page, "agent", NAMES.alphaAi);

      await page.reload();
      await waitPinnedIds(page, "aside.board-sidebar", expectedOrder);

      const secondBrowserPage = await openDesktop("zh-CN");
      await waitPinnedIds(secondBrowserPage, "aside.board-sidebar", expectedOrder);
    },
  );
});

it("#564-3 默认点开（AI 排第一）与手动切走不被拉回：打开看板自动打开最早置顶的 AI，手动选中别的对话后新置顶推送排前项目但不拉回", async () => {
  await withPinBoard(
    {
      t3: { [PIN_LABEL_KEY]: "1700000001000" },
      t2: { [PIN_LABEL_KEY]: "1700000002000" },
    },
    async ({ core, openDesktop }) => {
      const page = await openDesktop("zh-CN");
      await waitPinnedIds(page, "aside.board-sidebar", [IDS.betaAi, IDS.alphaShell]);
      await waitOpenDetail(page, "agent", NAMES.betaAi);

      await expandAllInScope(page, "aside.board-sidebar");
      await page.locator(`aside.board-sidebar [data-testid^="project-section-"] [data-testid="agent-open-${IDS.alphaAi}"]`).click();
      await waitOpenDetail(page, "agent", NAMES.alphaAi);

      core.setLabelsElsewhere("t5", { [PIN_LABEL_KEY]: "1700000000500" });
      const updated = await waitPinnedIds(page, "aside.board-sidebar", [
        IDS.alphaExtraAi,
        IDS.alphaShell,
        IDS.betaAi,
      ]);
      expect(updated.projectOrder).toEqual(["alpha-repo", "beta-repo"]);

      const stillSelected = await readOpenDetail(page);
      expect(stillSelected.kind, "收到更早的置顶推送后仍应保持在手动选中的 AI 对话").toBe("agent");
      expect(stillSelected.title ?? "", "当前对话不应被拉回最早置顶项").toContain(NAMES.alphaAi);
    },
  );
});

it("#564-3 默认点开（普通终端排第一）：最早置顶的是普通终端时，打开看板自动打开该终端画面", async () => {
  await withPinBoard(
    {
      t2: { [PIN_LABEL_KEY]: "1700000001000" },
      t1: { [PIN_LABEL_KEY]: "1700000002000" },
    },
    async ({ openDesktop }) => {
      const page = await openDesktop("zh-CN");
      await waitPinnedIds(page, "aside.board-sidebar", [IDS.alphaShell, IDS.alphaAi]);
      const opened = await waitOpenDetail(page, "terminal", NAMES.alphaShell);
      expect(opened.title ?? "", "默认点开的普通终端页头应显示终端名字").toContain(NAMES.alphaShell);
    },
  );
});

it("#564-3 无置顶不默认点开：没有任何置顶时打开看板不自动选中任何对话且所有项目默认收起", async () => {
  await withPinBoard({}, async ({ openDesktop }) => {
    const page = await openDesktop("zh-CN");
    await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 6_000 });
    await waitPinnedIds(page, "aside.board-sidebar", []);
    const detail = await readOpenDetail(page);
    expect(detail.kind, "无置顶时打开看板应保持未选中状态").toBe("none");
  });
});

it("#564-3 手机宽度切走后不被拉回：带置顶打开先默认点开第一个，经三条杠抽屉切走后即使再收到新置顶推送也不再拉回", async () => {
  await withPinBoard(
    {
      t3: { [PIN_LABEL_KEY]: "1700000001000" },
    },
    async ({ core, openMobile }) => {
      const page = await openMobile("zh-CN");
      await waitOpenDetail(page, "agent", NAMES.betaAi);

      await page.getByTestId("mobile-drawer-trigger").click();
      const drawer = page.getByTestId("mobile-drawer-content");
      await drawer.waitFor({ state: "visible", timeout: 6_000 });
      await waitPinnedIds(page, '[data-testid="mobile-drawer-content"]', [IDS.betaAi]);

      await expandAllInScope(page, '[data-testid="mobile-drawer-content"]');
      await drawer.locator(`[data-testid^="project-section-"] [data-testid="agent-open-${IDS.alphaExtraAi}"]`).click();
      await waitOpenDetail(page, "agent", NAMES.alphaExtraAi);

      core.setLabelsElsewhere("t1", { [PIN_LABEL_KEY]: "1700000000500" });
      await page.getByTestId("mobile-drawer-trigger").click();
      await drawer.waitFor({ state: "visible", timeout: 6_000 });
      await waitPinnedIds(page, '[data-testid="mobile-drawer-content"]', [IDS.alphaAi, IDS.betaAi]);
      await page.keyboard.press("Escape");

      const detail = await readOpenDetail(page);
      expect(detail.kind, "手机宽度切到其他对话后收到新置顶推送不应再被拉回").toBe("agent");
      expect(detail.title ?? "", "当前打开的仍是手动选中的对话").toContain(NAMES.alphaExtraAi);
    },
  );
});
