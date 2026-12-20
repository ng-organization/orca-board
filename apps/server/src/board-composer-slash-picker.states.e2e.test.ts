import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import {
  clearComposer,
  gate,
  readComposer,
  typeInComposer,
  unavailableMessagePrefix,
} from "./board-composer-slash-picker-page-test-fixture.ts";
import {
  PICKER_COMMANDS,
  withPickerBoard,
  type SlashAnswer,
} from "./board-composer-slash-picker-test-fixture.ts";

// #450 验收标准第 5 条 + #517 第 7 条打回归并：读取中、出错与重试、刷新，以及出错时不挡输入与多轮连续回车发送。
const grillingOption = (page: Page): ReturnType<Page["getByRole"]> =>
  page.getByRole("option").filter({ hasText: "/grilling" }).first();

const control = (page: Page, label: string): ReturnType<Page["getByRole"]> =>
  page.getByRole("button", { name: label, exact: true }).or(page.getByText(label, { exact: true })).filter({ visible: true }).first();

it("验收 5 读取中：清单接口还没回时列表显示读取中，回来后显示清单", async () => {
  const first = gate<SlashAnswer>();
  await withPickerBoard({ answer: ({ index }) => (index === 0 ? first.promise : { commands: PICKER_COMMANDS }) }, async (board) => {
    const { page } = board;
    await typeInComposer(page, "/");
    await page.getByText("读取中").first().waitFor({ state: "visible" });
    await expect.poll(() => board.listCalls().length, { message: "这时清单请求还压着没回", timeout: 3_000 }).toBeGreaterThanOrEqual(1);
    first.open({ commands: PICKER_COMMANDS });
    await grillingOption(page).waitFor({ state: "visible" });
    await page.getByText("读取中").first().waitFor({ state: "hidden" });
  });
});

it("验收 5 出错重试与刷新：出错显示报错和「重试」，点重试带 refresh=true 恢复清单；清单上点「刷新」再带 refresh=true 重问", async () => {
  const message = await unavailableMessagePrefix("zh-CN");
  await withPickerBoard({ answer: (call) => (call.refresh ? { commands: PICKER_COMMANDS } : "unavailable") }, async (board) => {
    const { page } = board;
    await typeInComposer(page, "/");
    await page.getByText(message).first().waitFor({ state: "visible" });
    await control(page, "重试").waitFor({ state: "visible" });
    expect(board.listCalls().filter((c) => c.refresh), "点重试之前没有带 refresh=true 的请求").toEqual([]);

    await control(page, "重试").click();
    await expect.poll(() => board.listCalls().filter((c) => c.refresh).length, { message: "点重试后带 refresh=true 再问一次", timeout: 3_000 }).toBe(1);
    await grillingOption(page).waitFor({ state: "visible" });

    await control(page, "刷新").click();
    await expect.poll(() => board.listCalls().filter((c) => c.refresh).length, { message: "点刷新后带 refresh=true 重问", timeout: 3_000 }).toBe(2);
  });
});

it("验收 5 出错不挡（含 #517 多轮回车回归）：报错时照样能打字发命令，清空再打普通话马上回车每轮均照常发出", async () => {
  const message = await unavailableMessagePrefix("zh-CN");
  await withPickerBoard({ answer: () => "unavailable" }, async (board) => {
    const { page } = board;
    const expected: string[] = [];
    for (const second of ["出错也能发", "abc", "再来一句", "def"]) {
      await clearComposer(page);
      await typeInComposer(page, "/");
      await page.getByText(message).first().waitFor({ state: "visible" });
      await page.keyboard.type("grilling");
      expect((await readComposer(page)).value, "出错时照样能接着打字").toBe("/grilling");
      await page.keyboard.press("Enter");
      expected.push("/grilling");
      await expect.poll(() => board.sentTexts(), { message: "命令发出去", timeout: 3_000 }).toEqual(expected);

      await clearComposer(page);
      await typeInComposer(page, second);
      await page.keyboard.press("Enter");
      expected.push(second);
      await expect.poll(() => board.sentTexts(), { message: `「${second}」马上回车也发出去`, timeout: 3_000 }).toEqual(expected);
    }
  });
});
