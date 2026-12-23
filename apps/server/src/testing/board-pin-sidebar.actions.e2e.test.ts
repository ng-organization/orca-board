import { expect, it, vi } from "vitest";
import {
  IDS,
  PIN_LABEL_KEY,
  expandAllInScope,
  openPhoneList,
  tapPinInPageMenu,
  togglePinInProjectTree,
  waitPinnedIds,
  withPinBoard,
  type PinControlPatterns,
} from "./board-pin-sidebar-test-fixture.ts";

// #564-1 / #564-4（按决定第 75、81、83、93 条更新）：
// - 左栏 AI 与普通终端都能置顶/取消置顶，电脑点行上的图钉、手机从「⋯」里点，文字走双语词典；
// - 置顶的终端关掉后立刻从项目卡去掉且不留空行，全部关掉后项目头图钉消失且无独立置顶区。
const PIN_PATTERNS: PinControlPatterns = {
  pinOrUnpin: /取消置顶|置顶|unpin|\bpin\b/iu,
  unpinOnly: /取消置顶|unpin/iu,
  pinnedSection: /置顶|pinned/iu,
  excludeOpenAction: /取消置顶|置顶|unpin|\bpin\b|改名|重命名|rename|已读|mark.*read/iu,
};

const HAN_PATTERN = /\p{Script=Han}/u;
const WAIT = { timeout: 6_000, interval: 40 } as const;

async function verifyEnglishUnpinFlow(
  enPage: Awaited<ReturnType<Parameters<Parameters<typeof withPinBoard>[1]>[0]["openDesktop"]>>,
  core: Parameters<Parameters<typeof withPinBoard>[1]>[0]["core"],
): Promise<void> {
  await waitPinnedIds(enPage, "aside.board-sidebar", [IDS.alphaAi, IDS.alphaShell]);

  await expandAllInScope(enPage, "aside.board-sidebar");
  const enUnpinAiLabel = await togglePinInProjectTree({
    page: enPage, scopeSelector: "aside.board-sidebar", terminalId: IDS.alphaAi,
    expectAction: "unpin", patterns: PIN_PATTERNS,
  });
  expect(HAN_PATTERN.test(enUnpinAiLabel), "英文界面取消置顶按钮不应含中文").toBe(false);
  await waitPinnedIds(enPage, "aside.board-sidebar", [IDS.alphaShell]);
  await vi.waitFor(() => {
    expect(core.labelsOf("t1")[PIN_LABEL_KEY], "取消置顶 AI 后应清掉 orca.pinned").toBeUndefined();
  }, WAIT);

  const enUnpinShellLabel = await togglePinInProjectTree({
    page: enPage, scopeSelector: "aside.board-sidebar", terminalId: IDS.alphaShell,
    expectAction: "unpin", patterns: PIN_PATTERNS,
  });
  expect(HAN_PATTERN.test(enUnpinShellLabel), "英文界面普通终端取消置顶按钮不应含中文").toBe(false);
  await waitPinnedIds(enPage, "aside.board-sidebar", []);
  await vi.waitFor(() => {
    expect(core.labelsOf("t2")[PIN_LABEL_KEY], "取消置顶普通终端后应清掉 orca.pinned").toBeUndefined();
  }, WAIT);
}

it("#564-1 电脑宽度与双语词典：左栏 AI 和普通终端都能置顶和取消置顶，写入/清空 orca.pinned，英文界面不含中文", async () => {
  await withPinBoard({}, async ({ core, openDesktop }) => {
    const zhPage = await openDesktop("zh-CN");
    await waitPinnedIds(zhPage, "aside.board-sidebar", []);

    await expandAllInScope(zhPage, "aside.board-sidebar");
    const zhPinLabel = await togglePinInProjectTree({
      page: zhPage, scopeSelector: "aside.board-sidebar", terminalId: IDS.alphaAi,
      expectAction: "pin", patterns: PIN_PATTERNS,
    });
    expect(zhPinLabel.includes("置顶"), "中文界面置顶按钮无障碍名应含「置顶」").toBe(true);
    await waitPinnedIds(zhPage, "aside.board-sidebar", [IDS.alphaAi]);
    await vi.waitFor(() => {
      expect(core.labelsOf("t1")[PIN_LABEL_KEY], "AI 终端应写入十进制毫秒时间戳 orca.pinned").toMatch(/^\d+$/u);
    }, WAIT);

    await togglePinInProjectTree({
      page: zhPage, scopeSelector: "aside.board-sidebar", terminalId: IDS.alphaShell,
      expectAction: "pin", patterns: PIN_PATTERNS,
    });
    await waitPinnedIds(zhPage, "aside.board-sidebar", [IDS.alphaAi, IDS.alphaShell]);
    await vi.waitFor(() => {
      expect(core.labelsOf("t2")[PIN_LABEL_KEY], "普通终端应写入十进制毫秒时间戳 orca.pinned").toMatch(/^\d+$/u);
    }, WAIT);

    await verifyEnglishUnpinFlow(await openDesktop("en"), core);
  });
});

// #1340：手机上每行没有图钉按钮，置顶和取消都从对话页、普通终端页右上角「⋯」里点。
it("#564-1 手机宽度：360×800 用手指，AI 从对话页「⋯」、普通终端从终端页「⋯」置顶和取消置顶，写入/清空 orca.pinned", async () => {
  await withPinBoard({}, async ({ core, openMobile }) => {
    const page = await openMobile("zh-CN");
    const home = ".board-narrow-home";
    const drawer = '[role="dialog"]';
    await waitPinnedIds(page, home, []);
    await expandAllInScope(page, home);
    expect(await page.locator(home).getByRole("button", { name: PIN_PATTERNS.pinOrUnpin }).count(), "手机列表里没有图钉按钮").toBe(0);

    expect(await tapPinInPageMenu(page, home, IDS.alphaAi, "agent")).toBe("置顶");
    await openPhoneList(page);
    await waitPinnedIds(page, drawer, [IDS.alphaAi]);
    await vi.waitFor(() => { expect(core.labelsOf("t1")[PIN_LABEL_KEY]).toMatch(/^\d+$/u); }, WAIT);

    await expandAllInScope(page, drawer);
    expect(await tapPinInPageMenu(page, drawer, IDS.alphaShell, "terminal")).toBe("置顶");
    await openPhoneList(page);
    await waitPinnedIds(page, drawer, [IDS.alphaAi, IDS.alphaShell]);
    await vi.waitFor(() => { expect(core.labelsOf("t2")[PIN_LABEL_KEY]).toMatch(/^\d+$/u); }, WAIT);

    expect(await tapPinInPageMenu(page, drawer, IDS.alphaAi, "agent")).toBe("取消置顶");
    await openPhoneList(page);
    await waitPinnedIds(page, drawer, [IDS.alphaShell]);

    expect(await tapPinInPageMenu(page, drawer, IDS.alphaShell, "terminal")).toBe("取消置顶");
    await openPhoneList(page);
    await waitPinnedIds(page, drawer, []);
    await vi.waitFor(() => {
      expect(core.labelsOf("t1")[PIN_LABEL_KEY]).toBeUndefined();
      expect(core.labelsOf("t2")[PIN_LABEL_KEY]).toBeUndefined();
    }, WAIT);
  });
});

it("#564-4 终端关掉与无置顶清理：置顶的终端关掉后立刻去掉且不留空行，全部关掉后项目头图钉消失", async () => {
  await withPinBoard(
    {
      t1: { [PIN_LABEL_KEY]: "1700000001000" },
      t2: { [PIN_LABEL_KEY]: "1700000002000" },
    },
    async ({ core, openDesktop }) => {
      const page = await openDesktop("zh-CN");
      await waitPinnedIds(page, "aside.board-sidebar", [IDS.alphaAi, IDS.alphaShell]);

      core.removeTerminal("t1");
      await waitPinnedIds(page, "aside.board-sidebar", [IDS.alphaShell]);

      core.removeTerminal("t2");
      const empty = await waitPinnedIds(page, "aside.board-sidebar", []);
      expect(empty.pinnedProjects, "一个置顶都没有时项目头不显示图钉").toEqual([]);
    },
  );
});
