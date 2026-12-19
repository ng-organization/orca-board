import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import {
  clearComposer,
  commandList,
  readComposer,
  readOptions,
  typeInComposer,
} from "./board-composer-slash-picker-page-test-fixture.ts";
import {
  PICKER_COMMANDS,
  withPickerBoard,
  type PickerBoard,
} from "./board-composer-slash-picker-test-fixture.ts";

// #450 验收标准第 3、4 条：选中（方向键 + 回车、Tab、鼠标点）和关掉 / 不弹。
// 「高亮的那条」看发话框的 aria-activedescendant（没有再看 aria-selected="true"）。
const NAMES = PICKER_COMMANDS.map((c) => c.name);
const PICKED = "/grilling ";

async function openWith(page: Page, typed: string): Promise<void> {
  await clearComposer(page);
  await typeInComposer(page, typed);
  await commandList(page).waitFor({ state: "visible" });
  await page.getByRole("option").first().waitFor({ state: "visible" });
}

/** 选中后：发话框里是「/grilling 」、光标在末尾、列表关掉、发话接口没被调用；再按回车才发出 /grilling。 */
async function expectPickedThenSend(board: PickerBoard, how: string): Promise<void> {
  const { page } = board;
  await commandList(page).waitFor({ state: "hidden" });
  const after = await readComposer(page);
  expect.soft(after.value, `${how}后发话框里是「${PICKED}」（末尾一个空格）`).toBe(PICKED);
  expect.soft(after.focused, `${how}后光标在发话框里`).toBe(true);
  expect.soft([after.selectionStart, after.selectionEnd], `${how}后光标在末尾`).toEqual([PICKED.length, PICKED.length]);
  expect.soft(board.sentTexts(), `${how}后什么都没发出去`).toEqual([]);

  const before = board.sentTexts().length;
  await page.keyboard.press("Enter");
  await expect.poll(() => board.sentTexts().length, { message: `${how}后再按回车才发出`, timeout: 3_000 }).toBe(before + 1);
  expect(board.sentTexts().map((t) => t.trim()), `${how}后再按回车，发话接口收到的是 /grilling`).toEqual(["/grilling"]);
  await expect.poll(async () => (await readComposer(page)).value, { message: "发出去后发话框清空", timeout: 3_000 }).toBe("");
}

it("验收 3 选中（方向键 + 回车）：方向键移动高亮，回车选中，发话框里是「/grilling 」，光标在末尾，列表关掉，没有发话；再回车才发", async () => {
  await withPickerBoard({}, async (board) => {
    const { page } = board;
    await openWith(page, "/");
    const start = await readOptions(page, NAMES);
    const target = start.options.findIndex((o) => o.name === "grilling");
    expect(target, "列表里有 grilling").toBeGreaterThanOrEqual(0);

    // 先往下一格，确认高亮真的随方向键移动。
    const from = start.highlightedIndex;
    await page.keyboard.press("ArrowDown");
    const moved = await readOptions(page, NAMES);
    expect(moved.highlightedIndex, `按↓后高亮往下移一条（从 ${String(from)}）`).toBe(from < 0 ? 0 : Math.min(from + 1, start.options.length - 1));
    await page.keyboard.press("ArrowUp");
    const back = (await readOptions(page, NAMES)).highlightedIndex;
    expect(from < 0 || back === from, `按↑后高亮回到原来那条（原来 ${String(from)}，现在 ${String(back)}）`).toBe(true);

    // 再用方向键走到 grilling。
    for (let guard = 0; guard < start.options.length * 2; guard += 1) {
      const now = (await readOptions(page, NAMES)).highlightedIndex;
      if (now === target) break;
      await page.keyboard.press(now < target ? "ArrowDown" : "ArrowUp");
    }
    expect((await readOptions(page, NAMES)).highlightedIndex, "方向键能把高亮移到 grilling").toBe(target);
    await page.keyboard.press("Enter");
    await expectPickedThenSend(board, "方向键 + 回车选中");
  });
});

it("验收 3 选中（Tab）：打 /gri 按 Tab 选中，发话框里是「/grilling 」，光标在末尾，列表关掉，没有发话；再回车才发", async () => {
  await withPickerBoard({}, async (board) => {
    await openWith(board.page, "/gri");
    expect((await readOptions(board.page, NAMES)).options.map((o) => o.name), "/gri 列表里有 grilling").toContain("grilling");
    await board.page.keyboard.press("Tab");
    await expectPickedThenSend(board, "Tab 选中");
  });
});

it("验收 3 选中（鼠标点）：打 /gri 用鼠标点 grilling，发话框里是「/grilling 」，光标在末尾，列表关掉，没有发话；再回车才发", async () => {
  await withPickerBoard({}, async (board) => {
    await openWith(board.page, "/gri");
    expect((await readOptions(board.page, NAMES)).options.map((o) => o.name), "/gri 列表里有 grilling").toContain("grilling");
    await commandList(board.page).getByRole("option").filter({ hasText: "/grilling" }).click();
    await expectPickedThenSend(board, "鼠标点选中");
  });
});

it("验收 4 关掉：Esc 关掉列表、文字不变；打空格列表关掉；删掉开头的 / 列表关掉", async () => {
  await withPickerBoard({}, async ({ page }) => {
    await openWith(page, "/gri");
    await page.keyboard.press("Escape");
    await commandList(page).waitFor({ state: "hidden" });
    expect.soft((await readComposer(page)).value, "Esc 后文字不变").toBe("/gri");
    await page.getByTestId("composer-textarea").waitFor({ state: "visible" });

    await openWith(page, "/gri");
    await page.keyboard.type(" ");
    await commandList(page).waitFor({ state: "hidden" });
    expect.soft((await readComposer(page)).value, "打了空格").toBe("/gri ");

    await openWith(page, "/gri");
    // macOS 上 Playwright 把 Home 翻成滚动文档命令、不移光标（macEditingCommands.ts），行首需用 Meta+ArrowLeft。
    await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowLeft" : "Home");
    await page.keyboard.press("Delete");
    expect.soft((await readComposer(page)).value, "开头的 / 删掉了").toBe("gri");
    await commandList(page).waitFor({ state: "hidden" });

    await openWith(page, "/");
    await page.keyboard.press("Backspace");
    expect.soft((await readComposer(page)).value, "唯一的 / 删掉了").toBe("");
    await commandList(page).waitFor({ state: "hidden" });
  });
});

it("验收 4 不弹：/ 不在开头（你好 /gri）时不弹列表", async () => {
  await withPickerBoard({}, async ({ page }) => {
    await typeInComposer(page, "你好 /gri");
    const composer = await readComposer(page);
    expect.soft(composer.value, "文字打进去了").toBe("你好 /gri");
    expect.soft(await commandList(page).count(), "/ 不在开头不弹列表").toBe(0);
    expect.soft(composer.expanded, "发话框没有标成展开").not.toBe("true");

    // 对照：同一个页面清空后打 /gri 会弹，说明上面没弹不是因为清单没取到。
    await openWith(page, "/gri");
  });
});
