import { expect, it, vi } from "vitest";
import {
  IDS,
  PIN_LABEL_KEY,
  expandAllInScope,
  togglePinInProjectTree,
  waitPinnedIds,
  withPinBoard,
  type PinControlPatterns,
} from "./board-pin-sidebar-test-fixture.ts";

// #564-1（左栏 AI 与普通终端都能钉住/取消钉住，电脑与手机宽度都直接点得到，文字走双语词典）
// 与 #564-4（钉住的终端关掉后立刻消失不留空行，无钉住时不显示钉住区）的真浏览器验收测试。
const PIN_PATTERNS: PinControlPatterns = {
  pinOrUnpin: /取消钉住|钉住|unpin|\bpin\b/iu,
  unpinOnly: /取消钉住|unpin/iu,
  pinnedSection: /钉住|pinned/iu,
  excludeOpenAction: /取消钉住|钉住|unpin|\bpin\b|改名|重命名|rename|已读|mark.*read/iu,
};

const HAN_PATTERN = /\p{Script=Han}/u;
const WAIT = { timeout: 6_000, interval: 40 } as const;

async function verifyEnglishUnpinFlow(
  enPage: Awaited<ReturnType<Parameters<Parameters<typeof withPinBoard>[1]>[0]["openDesktop"]>>,
  core: Parameters<Parameters<typeof withPinBoard>[1]>[0]["core"],
): Promise<void> {
  const enArea = await waitPinnedIds(enPage, "aside.board-sidebar", PIN_PATTERNS.pinnedSection, [IDS.alphaAi, IDS.alphaShell]);
  expect(enArea.headerTexts.some((text) => /pinned/iu.test(text)), "英文界面钉住区标题或无障碍名应含 Pinned").toBe(true);
  expect(enArea.headerTexts.some((text) => HAN_PATTERN.test(text)), "英文界面钉住区文字不应出现硬编码中文").toBe(false);

  await expandAllInScope(enPage, "aside.board-sidebar");
  const enUnpinAiLabel = await togglePinInProjectTree({
    page: enPage, scopeSelector: "aside.board-sidebar", terminalId: IDS.alphaAi,
    expectAction: "unpin", hoverFirst: true, patterns: PIN_PATTERNS,
  });
  expect(HAN_PATTERN.test(enUnpinAiLabel), "英文界面取消钉住按钮不应含中文").toBe(false);
  await waitPinnedIds(enPage, "aside.board-sidebar", PIN_PATTERNS.pinnedSection, [IDS.alphaShell]);
  await vi.waitFor(() => {
    expect(core.labelsOf("t1")[PIN_LABEL_KEY], "取消钉住 AI 后应清掉 orca.pinned").toBeUndefined();
  }, WAIT);

  const enUnpinShellLabel = await togglePinInProjectTree({
    page: enPage, scopeSelector: "aside.board-sidebar", terminalId: IDS.alphaShell,
    expectAction: "unpin", hoverFirst: true, patterns: PIN_PATTERNS,
  });
  expect(HAN_PATTERN.test(enUnpinShellLabel), "英文界面普通终端取消钉住按钮不应含中文").toBe(false);
  await waitPinnedIds(enPage, "aside.board-sidebar", PIN_PATTERNS.pinnedSection, []);
  await vi.waitFor(() => {
    expect(core.labelsOf("t2")[PIN_LABEL_KEY], "取消钉住普通终端后应清掉 orca.pinned").toBeUndefined();
  }, WAIT);
}

it("#564-1 电脑宽度与双语词典：左栏 AI 和普通终端都能钉住和取消钉住，写入/清空 orca.pinned，英文界面不含中文", async () => {
  await withPinBoard({}, async ({ core, openDesktop }) => {
    const zhPage = await openDesktop("zh-CN");
    await waitPinnedIds(zhPage, "aside.board-sidebar", PIN_PATTERNS.pinnedSection, []);

    await expandAllInScope(zhPage, "aside.board-sidebar");
    await togglePinInProjectTree({
      page: zhPage, scopeSelector: "aside.board-sidebar", terminalId: IDS.alphaAi,
      expectAction: "pin", hoverFirst: true, patterns: PIN_PATTERNS,
    });
    const afterAi = await waitPinnedIds(zhPage, "aside.board-sidebar", PIN_PATTERNS.pinnedSection, [IDS.alphaAi]);
    expect(afterAi.headerTexts.some((text) => text.includes("钉住")), "中文界面钉住区标题或无障碍名应含「钉住」").toBe(true);
    await vi.waitFor(() => {
      expect(core.labelsOf("t1")[PIN_LABEL_KEY], "AI 终端应写入十进制毫秒时间戳 orca.pinned").toMatch(/^\d+$/u);
    }, WAIT);

    await togglePinInProjectTree({
      page: zhPage, scopeSelector: "aside.board-sidebar", terminalId: IDS.alphaShell,
      expectAction: "pin", hoverFirst: true, patterns: PIN_PATTERNS,
    });
    await waitPinnedIds(zhPage, "aside.board-sidebar", PIN_PATTERNS.pinnedSection, [IDS.alphaAi, IDS.alphaShell]);
    await vi.waitFor(() => {
      expect(core.labelsOf("t2")[PIN_LABEL_KEY], "普通终端应写入十进制毫秒时间戳 orca.pinned").toMatch(/^\d+$/u);
    }, WAIT);

    await verifyEnglishUnpinFlow(await openDesktop("en"), core);
  });
});

it("#564-1 手机宽度：360×800 下不靠鼠标悬停，AI 和普通终端的钉住与取消钉住按钮都直接可见可点", async () => {
  await withPinBoard({}, async ({ core, openMobile }) => {
    const page = await openMobile("zh-CN");
    await waitPinnedIds(page, ".board-narrow-home", PIN_PATTERNS.pinnedSection, []);
    await expandAllInScope(page, ".board-narrow-home");

    await togglePinInProjectTree({
      page,
      scopeSelector: ".board-narrow-home",
      terminalId: IDS.alphaAi,
      expectAction: "pin",
      hoverFirst: false,
      patterns: PIN_PATTERNS,
    });
    await waitPinnedIds(page, ".board-narrow-home", PIN_PATTERNS.pinnedSection, [IDS.alphaAi]);
    await vi.waitFor(() => {
      expect(core.labelsOf("t1")[PIN_LABEL_KEY]).toMatch(/^\d+$/u);
    }, WAIT);

    await togglePinInProjectTree({
      page,
      scopeSelector: ".board-narrow-home",
      terminalId: IDS.alphaShell,
      expectAction: "pin",
      hoverFirst: false,
      patterns: PIN_PATTERNS,
    });
    await waitPinnedIds(page, ".board-narrow-home", PIN_PATTERNS.pinnedSection, [IDS.alphaAi, IDS.alphaShell]);
    await vi.waitFor(() => {
      expect(core.labelsOf("t2")[PIN_LABEL_KEY]).toMatch(/^\d+$/u);
    }, WAIT);

    await togglePinInProjectTree({
      page,
      scopeSelector: ".board-narrow-home",
      terminalId: IDS.alphaAi,
      expectAction: "unpin",
      hoverFirst: false,
      patterns: PIN_PATTERNS,
    });
    await waitPinnedIds(page, ".board-narrow-home", PIN_PATTERNS.pinnedSection, [IDS.alphaShell]);

    await togglePinInProjectTree({
      page,
      scopeSelector: ".board-narrow-home",
      terminalId: IDS.alphaShell,
      expectAction: "unpin",
      hoverFirst: false,
      patterns: PIN_PATTERNS,
    });
    await waitPinnedIds(page, ".board-narrow-home", PIN_PATTERNS.pinnedSection, []);
    await vi.waitFor(() => {
      expect(core.labelsOf("t1")[PIN_LABEL_KEY]).toBeUndefined();
      expect(core.labelsOf("t2")[PIN_LABEL_KEY]).toBeUndefined();
    }, WAIT);
  });
});

it("#564-4 终端关掉与无钉住隐藏：钉住的终端关掉后钉住区立刻消失不留空行，全部关掉后不显示钉住区", async () => {
  await withPinBoard(
    {
      t1: { [PIN_LABEL_KEY]: "1700000001000" },
      t2: { [PIN_LABEL_KEY]: "1700000002000" },
    },
    async ({ core, openDesktop }) => {
      const page = await openDesktop("zh-CN");
      await waitPinnedIds(page, "aside.board-sidebar", PIN_PATTERNS.pinnedSection, [IDS.alphaAi, IDS.alphaShell]);

      core.removeTerminal("t1");
      await waitPinnedIds(page, "aside.board-sidebar", PIN_PATTERNS.pinnedSection, [IDS.alphaShell]);

      core.removeTerminal("t2");
      const empty = await waitPinnedIds(page, "aside.board-sidebar", PIN_PATTERNS.pinnedSection, []);
      expect(empty.hasPinnedHeader, "一个钉住都没有时不应显示钉住区").toBe(false);
    },
  );
});
