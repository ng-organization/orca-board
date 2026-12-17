import type { Page } from "playwright-core";
import { expect, it, vi } from "vitest";
import { expandCollapsedProjects } from "../board-browser-test-fixture.ts";
import { withBoardTools } from "./project-other-group-board-test-fixture.ts";
import { withOtherGroupEnv } from "./project-other-group-test-fixture.ts";
import {
  IDS, LOCAL_AI_NAME, REMOTE_AI_NAME, REMOTE_MACHINE, REMOTE_SHELL_NAME, disconnectRemote, remoteLayout, waitForAllReachable,
} from "./agent-machine-reachable-test-fixture.ts";

// #415 验收第 4 条：真浏览器打开看板（后台 + 假的 herdr-core），读左栏（选中一个 AI 后出现的 aside.board-sidebar）。
// 终端行按 #352 定下的约定找：`[role="treeitem"][data-terminal-id="<终端号>"]`。「连不上」标记 = 行里看得到的文字含
// 中文词典的「对应电脑连不上」，就是普通终端行现在显示的那个标记。
// 摆的终端和「断开」的做法同 agent-machine-reachable.api.integration.test.ts：box2（m2）上一个活着的 AI（m2:t1）、
// 一个崩掉的 AI、一个普通终端（m2:t3），本机 m1 一个 AI（点它打开左栏）。

const ZH_UNREACHABLE = "对应电脑连不上";
const ROW = (id: string): string => `aside.board-sidebar [role="treeitem"][data-terminal-id="${id}"]`;

/** 点总览里的本机 AI 让左栏出现，再展开左栏里收起的项目行和普通终端。 */
async function openSidebar(page: Page): Promise<void> {
  await expandCollapsedProjects(page);
  await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().getByText(LOCAL_AI_NAME, { exact: true }).first().click();
  const sidebar = page.locator("aside.board-sidebar");
  await sidebar.waitFor({ state: "visible", timeout: 8_000 });
  await expandCollapsedProjects(sidebar);
  const collapsedPlain = sidebar.locator('[data-testid^="plain-terminals-toggle-"][aria-expanded="false"]');
  while ((await collapsedPlain.count()) > 0) {
    await collapsedPlain.first().click();
  }
}

/** 左栏里 box2 上的 AI 行和普通终端行看得到的文字。 */
async function readRows(page: Page): Promise<{ readonly ai: string; readonly shell: string }> {
  const text = async (id: string): Promise<string> => {
    const row = page.locator(ROW(id));
    return (await row.count()) > 0 ? await row.first().innerText() : "(左栏里没有这一行)";
  };
  return { ai: await text(IDS.remoteAi), shell: await text(IDS.remoteShell) };
}

async function expectBothMarked(page: Page, when: string): Promise<void> {
  await vi.waitFor(async () => {
    const rows = await readRows(page);
    const where = JSON.stringify(rows);
    expect(rows.shell, `${when}：普通终端行显示「连不上」标记：${where}`).toContain(ZH_UNREACHABLE);
    expect(rows.ai, `${when}：AI 行跟普通终端行一样显示「连不上」标记：${where}`).toContain(ZH_UNREACHABLE);
  }, { timeout: 5_000, interval: 50 });
}

it("#415 验收 4 看板左栏：box2 断开后，开着的看板和断开期间新打开的看板里，box2 上的 AI 行都跟普通终端行一样显示「连不上」标记", async () => {
  await withBoardTools(async ({ distDir, openBoard }) => {
    await withOtherGroupEnv({ machines: { [REMOTE_MACHINE]: "connected" }, layout: remoteLayout, boardDistDir: distDir }, async ({ boot, core }) => {
      const server = await boot();
      await waitForAllReachable(server);
      const open = await openBoard(server, "zh-CN");
      await openSidebar(open);
      await vi.waitFor(async () => {
        const rows = await readRows(open);
        const where = JSON.stringify(rows);
        expect(rows.ai, `连着时 AI 行在左栏、没有「连不上」标记：${where}`).toContain(REMOTE_AI_NAME);
        expect(rows.shell, `连着时普通终端行在左栏、没有「连不上」标记：${where}`).toContain(REMOTE_SHELL_NAME);
        expect([rows.ai, rows.shell].some((t) => t.includes(ZH_UNREACHABLE)), where).toBe(false);
      }, { timeout: 5_000, interval: 50 });

      await disconnectRemote(core);
      await expectBothMarked(open, "开着的看板");

      const fresh = await openBoard(server, "zh-CN");
      await openSidebar(fresh);
      await expectBothMarked(fresh, "断开期间新打开的看板");
    });
  });
});
