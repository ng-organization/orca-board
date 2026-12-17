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

// #450 验收标准第 5 条：读取中、出错、重试、刷新。清单接口在浏览器里截住：压着不回 / 回 502 SLASH_COMMANDS_UNAVAILABLE /
// 回造好的清单；看列表里显示的文字，以及清单接口和发话接口收到的请求。
const grillingOption = (page: Page): ReturnType<Page["getByRole"]> =>
  page.getByRole("option").filter({ hasText: "/grilling" }).first();

/** 「重试」「刷新」：按钮的读屏名字或看得见的文字。 */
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

it("验收 5 出错：接口返回错误时列表显示词典里的报错和「重试」，点重试带 refresh=true 再问一次，成功后显示清单", async () => {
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
  });
});

it("验收 5 刷新：列表上有「刷新」，点了带 refresh=true 重问", async () => {
  await withPickerBoard({}, async (board) => {
    const { page } = board;
    await typeInComposer(page, "/");
    await grillingOption(page).waitFor({ state: "visible" });
    expect(board.listCalls().filter((c) => c.refresh), "点刷新之前没有带 refresh=true 的请求").toEqual([]);
    await control(page, "刷新").click();
    await expect.poll(() => board.listCalls().filter((c) => c.refresh).length, { message: "点刷新后带 refresh=true 重问", timeout: 3_000 }).toBe(1);
  });
});

it("验收 5 出错不挡：接口出错、列表显示报错时照样能打字、能发话", async () => {
  const message = await unavailableMessagePrefix("zh-CN");
  await withPickerBoard({ answer: () => "unavailable" }, async (board) => {
    const { page } = board;
    await typeInComposer(page, "/");
    await page.getByText(message).first().waitFor({ state: "visible" });
    await page.keyboard.type("grilling");
    expect((await readComposer(page)).value, "出错时照样能接着打字").toBe("/grilling");
    await page.keyboard.press("Enter");
    await expect.poll(() => board.sentTexts(), { message: "出错时回车照样发出去", timeout: 3_000 }).toEqual(["/grilling"]);

    await clearComposer(page);
    await typeInComposer(page, "出错也能发");
    await page.keyboard.press("Enter");
    await expect.poll(() => board.sentTexts(), { message: "普通的话也照样发出去", timeout: 3_000 }).toEqual(["/grilling", "出错也能发"]);
  });
});
