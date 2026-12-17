import { expect, it } from "vitest";
import { z } from "zod";
import { settleFrames } from "./board-composer-test-fixture.ts";
import {
  U5_MOBILE,
  conversationHeaderMenuTrigger,
  expandAllIn,
  openAgentConversation,
  withU5Board,
  type U5TerminalSpec,
} from "./board-conversation-u5-test-fixture.ts";

// #642 验收打回测试：手机 390×844 通过左侧抽屉切换对话后立刻点开右上「⋯」菜单，
// 抽屉 220ms 收起卸载时的焦点回收不得把刚打开的「⋯」菜单关掉或抢走菜单焦点，
// 否则会导致菜单关闭（复现 CI 中 board-terminal-viewport-resize 第 2 条超时）或方向键/Esc 失效。

const DRAWER_SWITCH_TERMINALS: readonly U5TerminalSpec[] = [
  { address: "t1", name: "first-agent", project: "u5-race-repo", state: "working", provider: "claude-code" },
  { address: "t2", name: "second-agent", project: "u5-race-repo", state: "working", provider: "claude-code" },
];

const FocusSnapshotSchema = z.object({
  menuVisible: z.boolean(),
  focusInsideMenu: z.boolean(),
  activeTestId: z.string(),
  activeRole: z.string(),
});

it("#642 验收打回（手机抽屉切换对话后立刻开「⋯」菜单）：抽屉卸载后菜单不关闭、焦点不被抢回三条杠，方向键可选中菜单项", async () => {
  await withU5Board({ terminals: DRAWER_SWITCH_TERMINALS, withSession: true }, async ({ openPage }) => {
    const page = await openPage({ viewport: U5_MOBILE, locale: "zh-CN" });
    await openAgentConversation(page, "m1:t1");

    await page.getByTestId("mobile-drawer-trigger").click();
    const drawer = page.getByTestId("mobile-drawer-content");
    await drawer.waitFor({ state: "visible", timeout: 5_000 });
    await expandAllIn(drawer);
    await drawer.getByTestId("agent-open-m1:t2").click();

    await conversationHeaderMenuTrigger(page).click();
    const menu = page.locator('[role="menu"]').filter({ visible: true }).first();
    await menu.waitFor({ state: "visible", timeout: 5_000 });

    await drawer.waitFor({ state: "detached", timeout: 5_000 });
    await settleFrames(page);

    const afterDrawer = FocusSnapshotSchema.parse(await page.evaluate(`(() => {
      const m = document.querySelector('[role="menu"]');
      const r = m?.getBoundingClientRect() ?? null;
      const menuVisible = m !== null && r !== null && r.width > 0 && r.height > 0 && getComputedStyle(m).visibility !== "hidden";
      const active = document.activeElement;
      return {
        menuVisible,
        focusInsideMenu: m !== null && active !== null && m.contains(active),
        activeTestId: active?.getAttribute("data-testid") ?? "",
        activeRole: active?.getAttribute("role") ?? "",
      };
    })()`));

    expect.soft(afterDrawer.menuVisible, "抽屉收起卸载后，「⋯」菜单不得被关闭").toBe(true);
    expect.soft(
      afterDrawer.focusInsideMenu,
      `抽屉收起卸载后焦点应留在「⋯」菜单内，不能被抢走（实测 activeTestId=${afterDrawer.activeTestId}）`,
    ).toBe(true);

    await page.keyboard.press("ArrowDown");
    const activeRole = z.string().parse(await page.evaluate('document.activeElement?.getAttribute("role") ?? ""'));
    expect(activeRole, "抽屉卸载后在「⋯」菜单按方向键仍应切到 menuitem").toBe("menuitem");
    await page.context().close();
  });
});
