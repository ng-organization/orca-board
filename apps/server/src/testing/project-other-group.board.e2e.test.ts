import { join } from "node:path";
import type { Page } from "playwright-core";
import { expect, it, vi } from "vitest";
import { pickFreePort, readSidebarHeaders, withBoardTools } from "./project-other-group-board-test-fixture.ts";
import type { CoreTerminalSpec } from "./project-other-group-core-test-fixture.ts";
import { makeFolder, makeRepo, withOtherGroupEnv } from "./project-other-group-test-fixture.ts";
import { appendOldFormatUpsert, oldFolderProject, rewriteToOldFormat } from "./project-other-group-upgrade-test-fixture.ts";

// #434 验收第 6 条和第 7 条「页面不报错」那一半：真浏览器打开看板（后台 + 假的 herdr-core），读左栏（选中一个 AI 后出现的
// aside.board-sidebar）。终端行按 #352 定下的约定找：`[role="treeitem"][data-terminal-id="m1:tN"]`；
// 「项目头」：左栏里不在任何终端行里的可见标题元素（h1–h6 或 role=heading），或整段文字就是「其他」/ "Other" / 仓库外文件夹名的
// 可见元素；行归它前面最近的那个项目头。仓库那组的项目头叫什么不判（#433 可能改），只判它不是「其他」、不是仓库外的文件夹。
//
// 摆的终端（本机 m1）：t1 AI alpha-lead 在仓库 alpha-repo；t2 AI loose-claude 在仓库外 scratch-x、没 parent；
// t3 AI orphan-claude 在仓库外 scratch-y、parent t99 不在看板上。t2、t3 都该在「其他」。

const ALPHA_ORIGIN = "https://example.com/example-org/alpha-repo.git";
const ZH_OTHER = "其他";
const EN_OTHER = "Other";
const HEADER_TEXTS = ["scratch-x", "scratch-y", ZH_OTHER, EN_OTHER];
const ROW = (id: string): string => `aside.board-sidebar [role="treeitem"][data-terminal-id="${id}"]`;

function layout(root: string): readonly CoreTerminalSpec[] {
  const alpha = makeRepo(join(root, "work", "alpha-repo"), ALPHA_ORIGIN);
  return [
    { address: "t1", name: "alpha-lead", kind: "claude", cwd: alpha, parent: null },
    { address: "t2", name: "loose-claude", kind: "claude", cwd: makeFolder(join(root, "loose", "scratch-x")), parent: null },
    { address: "t3", name: "orphan-claude", kind: "claude", cwd: makeFolder(join(root, "loose", "scratch-y")), parent: "t99" },
  ];
}

/** 点总览里的 alpha-lead 让左栏出现，并展开左栏收起的项目行。 */
async function openSidebar(page: Page): Promise<void> {
  await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().getByText("alpha-lead", { exact: true }).first().click();
  await page.locator("aside.board-sidebar").waitFor({ state: "visible", timeout: 8_000 });
  const collapsedProjects = page.locator('aside.board-sidebar [data-testid^="project-row-"] [aria-expanded="false"]');
  while ((await collapsedProjects.count()) > 0) {
    await collapsedProjects.first().click();
  }
}

/** 左栏里只有一个 `otherText` 项目头，t2、t3 在它下面；t1 在别的项目头（仓库那组）下面。 */
async function expectOtherHeader(page: Page, otherText: string): Promise<void> {
  await vi.waitFor(async () => {
    const read = await readSidebarHeaders(page, HEADER_TEXTS);
    const where = JSON.stringify(read);
    expect(read.headers.filter((h) => h === ZH_OTHER || h === EN_OTHER), `左栏的项目头：${where}`).toEqual([otherText]);
    expect(read.headers.filter((h) => h.startsWith("scratch-")), `仓库外的文件夹不该成项目头：${where}`).toEqual([]);
    expect({ t2: read.placement["m1:t2"], t3: read.placement["m1:t3"] }, where).toEqual({ t2: otherText, t3: otherText });
    expect(["(none)", ZH_OTHER, EN_OTHER], `t1 在仓库那组的项目头下：${where}`).not.toContain(read.placement["m1:t1"]);
  }, { timeout: 5_000, interval: 50 });
}

/** 点左栏里的行：它被选中，右边打开这个 AI 的对话（对话区里有它的名字）。 */
async function expectRowOpensConversation(page: Page, terminalId: string, name: string): Promise<void> {
  const row = page.locator(ROW(terminalId));
  await row.click();
  await vi.waitFor(async () => {
    expect(await row.getAttribute("aria-selected"), `${terminalId} 被选中`).toBe("true");
    const view = page.getByTestId("conversation-view");
    expect(await view.isVisible(), `${terminalId} 的对话打开了`).toBe(true);
    expect(await view.innerText(), `对话区是 ${name} 的`).toContain(name);
  }, { timeout: 5_000, interval: 50 });
}

it("#434 验收 6 看板显示：有仓库外终端时左栏出现一个项目头「其他」/ \"Other\"（中英两份词典），里面的行能选中、能打开对话，跟别的项目的行一样", async () => {
  await withBoardTools(async ({ distDir, openBoard }) => {
    await withOtherGroupEnv({ layout, boardDistDir: distDir }, async ({ boot }) => {
      const server = await boot();
      const zh = await openBoard(server, "zh-CN");
      await openSidebar(zh);
      await expectOtherHeader(zh, ZH_OTHER);
      await expectRowOpensConversation(zh, "m1:t2", "loose-claude");
      await expectRowOpensConversation(zh, "m1:t3", "orphan-claude");
      await expectRowOpensConversation(zh, "m1:t1", "alpha-lead");
      expect(await zh.locator(ROW("m1:t3")).getAttribute("aria-selected"), "选了别的项目的行后，「其他」里的行不再选中").toBe("false");

      const en = await openBoard(server, "en-US");
      await openSidebar(en);
      await expectOtherHeader(en, EN_OTHER);
      await expectRowOpensConversation(en, "m1:t2", "loose-claude");
    });
  });
});

// 页面先连着新后台；停掉后台，把库改成本单之前的样子（t2 的 AI 记录指向旧的「电脑 + 路径」项目，补发窗口末尾补一条
// 旧后台写下、页面还没收到的旧格式 agent_upserted），再在同一个端口起新后台。页面自己重连（带断开前的序号）。
it("#434 验收 7 升级（页面）：开着的看板经历升级重启、补发里有旧格式事件，页面不报错，重连后照新规矩显示「其他」", async () => {
  await withBoardTools(async ({ distDir, openBoard }) => {
    let scratch = "";
    await withOtherGroupEnv({
      boardDistDir: distDir,
      layout: (root) => {
        const specs = layout(root);
        scratch = specs[1]?.cwd ?? "";
        return specs;
      },
    }, async ({ boot, stop }) => {
      const port = await pickFreePort();
      const first = await boot(port);
      const page = await openBoard(first, "zh-CN");
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => { pageErrors.push(err.message); });
      await openSidebar(page);
      await expectOtherHeader(page, ZH_OTHER);

      const dbFile = first.config.paths.dbFile;
      await stop(first);
      await page.getByTestId("offline-notice").waitFor({ state: "visible", timeout: 5_000 });
      const old = oldFolderProject("m1", scratch, "scratch-x");
      rewriteToOldFormat(dbFile, ["m1:t2"], old);
      appendOldFormatUpsert(dbFile, "m1:t2", old);

      await boot(port);
      await page.getByTestId("offline-notice").waitFor({ state: "hidden", timeout: 8_000 });
      await expectOtherHeader(page, ZH_OTHER);
      expect(pageErrors, "页面没有未捕获的报错").toEqual([]);
      expect(await page.getByTestId("error-banner").count(), "页面没有全局报错条").toBe(0);
    });
  });
});
