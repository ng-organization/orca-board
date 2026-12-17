import { join } from "node:path";
import { expect, it } from "vitest";
import {
  adr0024Names, expectNameShown, folderIn, keysWrittenWith, openConversation, renameInSidebar, withRenameBoard, type RenameLayout,
} from "./board-rename-test-fixture.ts";
import { makeRepo } from "./project-other-group-test-fixture.ts";

// #459 验收第 1、2 条：对话窗口改名。真浏览器（zh-CN）开看板，后台 + 假的 herdr-core（board-rename-core-test-fixture.ts）。
// 找行、对话页头、改名入口的约定写在 board-rename-test-fixture.ts 开头：左栏行里有一个读屏名字含「改名」「重命名」「起名」
// （或 Rename）的按钮，点了以后焦点进可编辑的框，回车保存。
//
// 摆的终端：本机 m1 的 t1（herdr-core 没给名字、没有标签）在仓库 rename-alpha；别的电脑 box2（看板上是 m2）的 t1
// 在文件夹 remote-work，带 Herdr 标签页名 where=远端任务。
const RENAME_CONTROL = /改名|重命名|起名|rename/iu;
const NEW_NAME = "登录页重构";

function layout(root: string): RenameLayout {
  const alpha = makeRepo(join(root, "rename-alpha"), null);
  return {
    terminals: [
      { address: "t1", name: null, cwd: alpha },
      { address: "box2/t1", name: null, cwd: folderIn(root, "remote-work"), labels: { where: "远端任务" } },
    ],
    machines: ["box2"],
  };
}

it("#459 标准 1 改名：左栏点 AI 行的改名、输入新名字回车，左栏和对话页头立即显示新名字；后台给 herdr-core 写终端标签，键名是 ADR 0024 写的那个", async () => {
  await withRenameBoard(layout, async ({ core, boot, open }) => {
    const page = await open(await boot());
    await openConversation(page, "m1:t1");

    await renameInSidebar(page, "m1:t1", NEW_NAME, RENAME_CONTROL);
    await expectNameShown(page, "m1:t1", NEW_NAME, true);

    const keys = keysWrittenWith(core, "t1", NEW_NAME);
    expect(keys, `写给 t1 的终端标签里有一个键的值是新名字（收到的写标签请求：${JSON.stringify(core.labelCalls)}）`).toHaveLength(1);
    const key = keys[0] ?? "";
    expect(adr0024Names(key), `键名 \`${key}\` 写在 ADR 0024 里`).toBe(true);
    expect(core.labelsOf("t1")[key], "herdr-core 里 t1 这个标签现在是新名字").toBe(NEW_NAME);
  });
});

it("#459 标准 1 改名（别的电脑上的 AI）：改 m2 上的 AI，标签写到 herdr-core 里带那台电脑前缀的终端 box2/t1，不写本机同号的 t1", async () => {
  await withRenameBoard(layout, async ({ core, boot, open }) => {
    const page = await open(await boot());
    await openConversation(page, "m2:t1");

    await renameInSidebar(page, "m2:t1", NEW_NAME, RENAME_CONTROL);
    await expectNameShown(page, "m2:t1", NEW_NAME, true);

    const keys = keysWrittenWith(core, "box2/t1", NEW_NAME);
    expect(keys, `写给 box2/t1 的终端标签里有一个键的值是新名字（收到的写标签请求：${JSON.stringify(core.labelCalls)}）`).toHaveLength(1);
    const key = keys[0] ?? "";
    expect(adr0024Names(key), `键名 \`${key}\` 写在 ADR 0024 里`).toBe(true);
    expect(core.labelsOf("box2/t1")[key], "herdr-core 里 box2/t1 这个标签现在是新名字").toBe(NEW_NAME);
    expect(core.labelsOf("t1")[key], "本机同号的 t1 没被写").toBeUndefined();
  });
});

it("#459 标准 2 存得住：改名后刷新页面、重启看板后台，仍显示新名字", async () => {
  await withRenameBoard(layout, async ({ boot, stop, open }) => {
    const first = await boot();
    const page = await open(first);
    await openConversation(page, "m1:t1");
    await renameInSidebar(page, "m1:t1", NEW_NAME, RENAME_CONTROL);
    await expectNameShown(page, "m1:t1", NEW_NAME, true);

    await page.reload();
    await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
    await openConversation(page, "m1:t1");
    await expectNameShown(page, "m1:t1", NEW_NAME, true);

    await stop(first);
    const again = await open(await boot());
    await openConversation(again, "m1:t1");
    const shown = await expectNameShown(again, "m1:t1", NEW_NAME, true);
    expect(shown.head, "重启后台后新开的页面，对话页头是新名字").toContain(NEW_NAME);
  });
});

// 名字来自终端标签：换一个全新的数据目录（ORCA_HOME）起后台、换一个新的浏览器上下文，后台和浏览器都没有旧记录，名字只能从标签来。
it("#459 标准 2 存得住（名字来自终端标签）：改名后用全新的数据目录起后台、新开页面，仍显示新名字", async () => {
  await withRenameBoard(layout, async ({ boot, stop, open }) => {
    const first = await boot();
    const page = await open(first);
    await openConversation(page, "m1:t1");
    await renameInSidebar(page, "m1:t1", NEW_NAME, RENAME_CONTROL);
    await expectNameShown(page, "m1:t1", NEW_NAME, true);
    await stop(first);

    const fresh = await open(await boot("orca-home-fresh"));
    await openConversation(fresh, "m1:t1");
    const shown = await expectNameShown(fresh, "m1:t1", NEW_NAME, true);
    expect(shown.row, "全新数据目录的后台，左栏是新名字").toContain(NEW_NAME);
  });
});
